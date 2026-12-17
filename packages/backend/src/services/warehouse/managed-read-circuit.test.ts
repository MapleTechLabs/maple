import { assert, describe, it } from "@effect/vitest"
import {
	EdgeCacheBackendError,
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
} from "@maple/cache"
import { WarehouseQueryError, WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { OrgId } from "@maple/domain"
import { makeTenant, scopedSql } from "./warehouse-query-test-support"
import { ManagedReadGuard, makeWarehouseExecutor, WarehouseDriverError } from "@maple/query-engine/execution"
import { Effect, Fiber, Latch } from "effect"
import { TestClock } from "effect/testing"
import { withManagedReadCircuit } from "./managed-read-circuit"

const outage = new WarehouseUpstreamError({ pipeName: "p", message: "gateway", upstreamStatus: 503 })
const down = () => Effect.fail(outage)
const read = <A, E>(org: string, run: (probe: boolean) => Effect.Effect<A, E>, endpoint = "gateway") =>
	Effect.gen(function* () {
		const guard = yield* ManagedReadGuard
		assert.isDefined(guard)
		return yield* guard(endpoint, org, "p", run)
	})
const trip = Effect.forEach(["a", "b", "c"], (org) => Effect.flip(read(org, down)), { discard: true })
const lane = <A, E>(effect: Effect.Effect<A, E>) =>
	withManagedReadCircuit(effect).pipe(
		Effect.provideService(EdgeCacheService, makeEdgeCacheService(makeMemoryBackend())),
	)

describe("managed warehouse circuit", () => {
	it.effect("bounds the 62-org error scan during a gateway outage, including transport retries", () =>
		lane(
			Effect.gen(function* () {
				let attempts = 0
				const executor = makeWarehouseExecutor({
					resolveRoute: (tenant) =>
						Effect.succeed({
							source: "org-jwt" as const,
							clientCacheKey: tenant.orgId,
							config: {
								kind: "tinybird-gateway" as const,
								url: "https://gateway.example.com",
								database: "maple",
								username: "reader",
								password: "test",
							},
						}),
					createClient: () =>
						Effect.succeed({
							sql: () =>
								Effect.suspend(() => {
									attempts++
									return Effect.fail(
										new WarehouseDriverError({
											reason: "server",
											status: 503,
											code: "503",
											message: "HTTP 503: high load",
										}),
									)
								}),
							insert: () => Effect.void,
						}),
				})
				const orgs = Array.from({ length: 62 }, (_, i) => OrgId.make(`org_${i}`))
				const scan = Effect.forEach(
					orgs,
					(orgId) =>
						Effect.flip(
							executor.compiledQuery({ ...makeTenant(), orgId }, scopedSql("SELECT 1"), {
								context: "errorIssuesScan",
							}),
						),
					{ concurrency: 4 },
				)
				const fiber = yield* Effect.forkChild(scan)
				yield* TestClock.adjust("3 seconds")
				const errors = yield* Fiber.join(fiber)
				assert.lengthOf(errors, 62)
				for (const error of errors) assert.instanceOf(error, WarehouseUpstreamError)
				// Three failed orgs plus at most three already in flight, three attempts each.
				assert.isAtMost(attempts, 18)
				assert.isAtLeast(attempts, 9)
				const before = attempts
				yield* TestClock.adjust("60 seconds")
				yield* scan
				assert.strictEqual(attempts, before + 1)
			}),
		),
	)
	it.effect(
		"shares the pause across lanes for one endpoint, probes once per lane and lets the marker expire",
		() =>
			Effect.gen(function* () {
				const cache = makeEdgeCacheService(makeMemoryBackend())
				const tick = <A, E>(effect: Effect.Effect<A, E>) =>
					withManagedReadCircuit(effect).pipe(Effect.provideService(EdgeCacheService, cache))
				yield* tick(trip)
				const blocked = yield* tick(Effect.flip(read("d", () => Effect.die("unexpected read"))))
				assert.instanceOf(blocked, WarehouseUpstreamError)
				assert.isFalse(yield* tick(read("d", Effect.succeed, "other")))
				yield* TestClock.adjust("30 seconds")
				yield* tick(
					Effect.gen(function* () {
						const probes = yield* Effect.forEach(
							["d", "e", "f"],
							(org) => read(org, Effect.succeed),
							{ concurrency: "unbounded" },
						)
						assert.deepStrictEqual(probes, [true, false, false])
					}),
				)
				assert.isTrue(yield* tick(read("g", Effect.succeed)))
				yield* TestClock.adjust("61 seconds")
				assert.isFalse(yield* tick(read("g", Effect.succeed)))
			}),
	)
	it.effect("a stale probe cannot erase another lane's renewed pause", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService(makeMemoryBackend())
			const tick = <A, E>(effect: Effect.Effect<A, E>) =>
				withManagedReadCircuit(effect).pipe(Effect.provideService(EdgeCacheService, cache))
			yield* tick(trip)
			yield* TestClock.adjust("30 seconds")
			const started = yield* Latch.make()
			const finish = yield* Latch.make()
			const stale = yield* Effect.forkChild(
				tick(read("d", () => Effect.andThen(started.open, finish.await))),
			)
			yield* started.await
			yield* tick(Effect.flip(read("e", down)))
			yield* finish.open
			yield* Fiber.join(stale)
			yield* tick(Effect.flip(read("f", () => Effect.die("stale probe deleted pause"))))
		}),
	)
	it.effect("a stalled marker write cannot stall the caller or disable local protection", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService({ ...makeMemoryBackend(), put: () => Effect.never })
			const fiber = yield* Effect.forkChild(
				withManagedReadCircuit(Effect.andThen(trip, Effect.flip(read("d", Effect.succeed)))).pipe(
					Effect.provideService(EdgeCacheService, cache),
				),
			)
			yield* TestClock.adjust("110 millis")
			assert.instanceOf(yield* Fiber.join(fiber), WarehouseUpstreamError)
		}),
	)
	it.effect("reopens after one failed probe even with concurrent callers", () =>
		lane(
			Effect.gen(function* () {
				yield* trip
				yield* TestClock.adjust("30 seconds")
				let calls = 0
				yield* Effect.forEach(
					["d", "e", "f"],
					(org) =>
						Effect.flip(
							read(org, (probe) =>
								Effect.gen(function* () {
									assert.isTrue(probe)
									calls++
									yield* Effect.yieldNow
									return yield* outage
								}),
							),
						),
					{ concurrency: "unbounded" },
				)
				assert.strictEqual(calls, 1)
				yield* TestClock.adjust("29 seconds")
				yield* Effect.flip(read("d", Effect.succeed))
				yield* TestClock.adjust("1 second")
				assert.isTrue(yield* read("d", Effect.succeed))
			}),
		),
	)
	it.effect(
		"ignores an isolated tenant, 429s, query errors, stale failures and failures separated by success",
		() =>
			lane(
				Effect.gen(function* () {
					for (const org of ["a", "a", "a", "b"])
						assert.strictEqual(yield* Effect.flip(read(org, down)), outage)
					yield* Effect.flip(
						read("c", () =>
							Effect.fail(
								new WarehouseUpstreamError({
									pipeName: "p",
									message: "rate",
									upstreamStatus: 429,
								}),
							),
						),
					)
					yield* Effect.flip(
						read("c", () =>
							Effect.fail(new WarehouseQueryError({ pipeName: "p", message: "timeout" })),
						),
					)
					assert.isFalse(yield* read("d", Effect.succeed))
					for (const org of ["c", "d"]) yield* Effect.flip(read(org, down))
					yield* TestClock.adjust("11 seconds")
					yield* Effect.flip(read("e", down))
					assert.isFalse(yield* read("f", Effect.succeed))
				}),
			),
	)
	it.effect("a late success cannot close an outage and interrupting a probe releases its permit", () =>
		lane(
			Effect.gen(function* () {
				const started = yield* Latch.make()
				const finish = yield* Latch.make()
				const stale = yield* Effect.forkChild(
					read("stale", () => Effect.andThen(started.open, finish.await)),
				)
				yield* started.await
				yield* trip
				yield* finish.open
				yield* Fiber.join(stale)
				yield* Effect.flip(read("d", Effect.succeed))
				yield* TestClock.adjust("30 seconds")
				const probing = yield* Latch.make()
				const probe = yield* Effect.forkChild(
					read("d", () => Effect.andThen(probing.open, Effect.never)),
				)
				yield* probing.await
				yield* Fiber.interrupt(probe)
				assert.isTrue(yield* read("e", Effect.succeed))
			}),
		),
	)
	it.effect("a running lane picks up another lane's pause without polling per query", () =>
		Effect.gen(function* () {
			let lookups = 0
			const memory = makeMemoryBackend()
			const cache = makeEdgeCacheService({
				...memory,
				get: (...args) => {
					lookups++
					return memory.get(...args)
				},
			})
			yield* withManagedReadCircuit(
				Effect.gen(function* () {
					yield* read("d", Effect.succeed)
					yield* read("e", Effect.succeed)
					assert.strictEqual(lookups, 1)
					yield* withManagedReadCircuit(trip)
					yield* TestClock.adjust("11 seconds")
					const blocked = yield* Effect.flip(read("f", Effect.succeed))
					assert.instanceOf(blocked, WarehouseUpstreamError)
					assert.strictEqual(lookups, 3)
				}),
			).pipe(Effect.provideService(EdgeCacheService, cache))
		}),
	)
	it.effect("keeps local protection when the edge cache is unavailable", () =>
		Effect.gen(function* () {
			const unavailable = (op: "get" | "put" | "delete") =>
				Effect.fail(new EdgeCacheBackendError({ op, message: "offline" }))
			const cache = makeEdgeCacheService({
				name: "memory",
				get: () => unavailable("get"),
				put: () => unavailable("put"),
				delete: () => unavailable("delete"),
			})
			yield* withManagedReadCircuit(
				Effect.gen(function* () {
					yield* trip
					yield* Effect.flip(read("d", Effect.succeed))
					yield* TestClock.adjust("30 seconds")
					assert.isTrue(yield* read("d", Effect.succeed))
					assert.isFalse(yield* read("e", Effect.succeed))
				}),
			).pipe(Effect.provideService(EdgeCacheService, cache))
		}),
	)
})
