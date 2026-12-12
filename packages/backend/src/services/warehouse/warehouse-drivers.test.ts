import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { parseStatement } from "@maple-dev/effect-orm/sql"
import { makeWarehouseExecutor, WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { WarehouseAuthError, WarehouseUpstreamError } from "@maple/domain/http"
import { defined } from "../../testing/defined"
import { createTinybirdSqlClient } from "./tinybird-client"
import { httpWith, makeClickHouseTestClient, makeTinybirdTestClient } from "./warehouse-driver-test-support"
import { makeTenant, scopedSql } from "./warehouse-query-test-support"

const executorWithFetch = (request: typeof fetch) => {
	const config = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "token" }
	return makeWarehouseExecutor({
		createClient: () => createTinybirdSqlClient(config).pipe(Effect.provide(httpWith(request))),
		resolveRoute: () => Effect.succeed({ source: "managed" as const, config, clientCacheKey: "test" }),
	})
}

describe("warehouse driver Effect boundaries", () => {
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "token" }
	const cases = [
		{
			name: "ClickHouse",
			make: (request: typeof fetch) => makeClickHouseTestClient(chConfig, request),
		},
		{
			name: "Tinybird",
			make: (request: typeof fetch) => makeTinybirdTestClient(tbConfig, request),
		},
	]

	for (const { name, make } of cases) {
		it.effect(`${name} defers requests and cancels each concurrent execution independently`, () =>
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>()
				const signals: AbortSignal[] = []
				const request: typeof fetch = (_input, init) =>
					new Promise((_resolve, reject) => {
						const signal = init?.signal
						if (!signal) throw new Error("Expected cancellation signal")
						signals.push(signal)
						signal.addEventListener("abort", () => reject(signal.reason), { once: true })
						if (signals.length === 2) Deferred.doneUnsafe(started, Effect.void)
					})
				const query = make(request).sql(parseStatement("SELECT 1 FORMAT JSON"))
				assert.strictEqual(signals.length, 0)
				const first = yield* Effect.forkChild(query)
				const second = yield* Effect.forkChild(query)
				yield* Deferred.await(started)
				yield* Fiber.interrupt(first)
				assert.isTrue(defined(signals[0]).aborted)
				assert.isFalse(defined(signals[1]).aborted)
				yield* Fiber.interrupt(second)
				assert.isTrue(defined(signals[1]).aborted)
				assert.strictEqual(signals.length, 2)
			}),
		)

		for (const bounded of [false, true]) {
			it.effect(
				`${name} cancels while reading a ${bounded ? "bounded" : "buffered"} response body`,
				() =>
					Effect.gen(function* () {
						const reading = yield* Deferred.make<AbortSignal>()
						let aborted = false
						const request: typeof fetch = async (_input, init) => {
							const signal = init?.signal
							if (!signal) throw new Error("Expected cancellation signal")
							return new Response(
								new ReadableStream({
									start(controller) {
										signal.addEventListener(
											"abort",
											() => {
												aborted = true
												controller.error(signal.reason)
											},
											{ once: true },
										)
									},
									pull() {
										Deferred.doneUnsafe(reading, Effect.succeed(signal))
									},
								}),
							)
						}
						const fiber = yield* Effect.forkChild(
							make(request).sql(
								parseStatement("SELECT 1 FORMAT JSON"),
								bounded ? { responseLimits: { maxBytes: 1024, maxRows: 10 } } : undefined,
							),
						)
						const signal = yield* Deferred.await(reading)
						yield* Fiber.interrupt(fiber)
						assert.isTrue(signal.aborted)
						assert.isTrue(aborted)
					}),
			)
		}

		for (const kind of ["rows", "bytes"] as const) {
			it.effect(`${name} preserves the ${kind} limit error`, () =>
				Effect.gen(function* () {
					const request: typeof fetch = async () =>
						new Response(
							name === "ClickHouse"
								? '{"value":1}\n{"value":2}\n'
								: '{"data":[{"value":1},{"value":2}]}',
						)
					const error = yield* Effect.flip(
						make(request).sql(parseStatement("SELECT 1 FORMAT JSON"), {
							responseLimits: {
								maxBytes: kind === "bytes" ? 1 : 1024,
								maxRows: kind === "rows" ? 1 : 10,
							},
						}),
					)
					assert.instanceOf(error, WarehouseResponseLimitError)
					assert.strictEqual(error.kind, kind)
				}),
			)
		}
	}

	it.effect("ClickHouse reports a single oversized row as a row limit, not the total", () =>
		Effect.gen(function* () {
			// No response limits: the native client's 16 MiB per-row default applies.
			const request: typeof fetch = async () =>
				new Response(`{"value":"${Str.repeat(16 * 1024 * 1024)("x")}"}\n`)
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, request).sql(parseStatement("SELECT 1 FORMAT JSON")),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
			assert.strictEqual(error.kind, "bytes")
			assert.match(error.message, /^A single result row exceeded 16777216 encoded bytes$/)
		}),
	)

	it.effect("Tinybird inserts are lazy and abort on interruption", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<AbortSignal>()
			let calls = 0
			const request: typeof fetch = (_input, init) =>
				new Promise((_resolve, reject) => {
					const signal = init?.signal
					if (!signal) throw new Error("Expected cancellation signal")
					calls++
					signal.addEventListener("abort", () => reject(signal.reason), { once: true })
					Deferred.doneUnsafe(started, Effect.succeed(signal))
				})
			const insert = makeTinybirdTestClient(tbConfig, request).insert("traces", [{ id: 1 }])
			assert.strictEqual(calls, 0)
			const fiber = yield* Effect.forkChild(insert)
			const signal = yield* Deferred.await(started)
			yield* Fiber.interrupt(fiber)
			assert.isTrue(signal.aborted)
			assert.strictEqual(calls, 1)
		}),
	)
})

it.effect("the executor's query budget aborts the adapter request without retrying", () =>
	Effect.gen(function* () {
		const started = yield* Deferred.make<AbortSignal>()
		let attempts = 0
		const request: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				const signal = init?.signal
				if (!signal) throw new Error("Expected cancellation signal")
				attempts++
				signal.addEventListener("abort", () => reject(signal.reason), { once: true })
				Deferred.doneUnsafe(started, Effect.succeed(signal))
			})
		const executor = executorWithFetch(request)
		const fiber = yield* Effect.forkChild(
			Effect.exit(
				executor.compiledQuery(
					makeTenant(),
					scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
					{ profile: "discovery" },
				),
			),
		)
		const signal = yield* Deferred.await(started)
		yield* TestClock.adjust("11 seconds")
		const exit = yield* Fiber.join(fiber)
		assert.isTrue(Exit.isFailure(exit))
		assert.isTrue(signal.aborted)
		assert.strictEqual(attempts, 1)
	}),
)

describe("compiled query retries through the Tinybird driver", () => {
	const run = Effect.fnUntraced(function* (statuses: readonly number[]) {
		let attempts = 0
		const executor = executorWithFetch(async () => {
			const status = statuses[attempts++]
			if (status === undefined) throw new Error("Unexpected retry")
			return status === 200
				? new Response('{"data":[{"ok":1}]}')
				: new Response('{"error":"Request refused"}', { status })
		})
		const fiber = yield* Effect.forkChild(
			Effect.result(
				executor.compiledQuery(
					makeTenant(),
					scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
				),
			),
		)
		yield* TestClock.adjust("1 second")
		const result = yield* Fiber.join(fiber)
		return { attempts, result }
	})

	it.effect("recovers after two 503s on the third attempt", () =>
		Effect.gen(function* () {
			const { attempts, result } = yield* run([503, 503, 200])
			assert.strictEqual(attempts, 3)
			assert.deepStrictEqual(yield* Effect.fromResult(result), [{ ok: 1 }])
		}),
	)

	it.effect("does not retry authentication failures", () =>
		Effect.gen(function* () {
			const { attempts, result } = yield* run([401])
			assert.strictEqual(attempts, 1)
			assert.instanceOf(yield* Effect.flip(Effect.fromResult(result)), WarehouseAuthError)
		}),
	)

	it.effect("preserves the upstream status after exhausting the retry budget", () =>
		Effect.gen(function* () {
			const { attempts, result } = yield* run([503, 503, 503])
			assert.strictEqual(attempts, 3)
			const error = yield* Effect.flip(Effect.fromResult(result))
			assert.instanceOf(error, WarehouseUpstreamError)
			assert.strictEqual(error.upstreamStatus, 503)
		}),
	)
})
