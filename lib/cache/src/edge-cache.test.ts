import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import {
	CachePartition,
	EdgeCacheBackendError,
	EdgeCacheService,
	makeEdgeCacheService,
	sharedAcrossPartitions,
	type EdgeCacheBackend,
} from "./edge-cache"
import { type OutboundSlotsCell } from "./outbound-slots"

// Any `Schema.Class` must survive the JSON round trip as a real instance; a local class states that.
class CachedPayload extends Schema.Class<CachedPayload>("CachedPayload")({
	result: Schema.Struct({
		kind: Schema.Literals(["timeseries"]),
		source: Schema.String,
		data: Schema.Array(
			Schema.Struct({
				bucket: Schema.String,
				series: Schema.Record(Schema.String, Schema.Number),
			}),
		),
	}),
}) {}

/**
 * In-memory backend that mirrors the Workers cache JSON-roundtrip:
 * `put` stringifies, `get` parses. This is what the production Workers
 * backend does — necessary to exercise the schema decode path that the
 * default in-process memory backend (which stores by reference) never hits.
 */
const makeJsonRoundtripBackend = (): EdgeCacheBackend & {
	store: Map<string, string>
} => {
	const store = new Map<string, string>()
	const composite = (bucket: string, hash: string) => `${bucket}:${hash}`
	return {
		name: "memory",
		store,
		get: (bucket, hash) =>
			Effect.sync(() => {
				const raw = store.get(composite(bucket, hash))
				if (raw === undefined) return undefined
				return JSON.parse(raw) as unknown
			}),
		put: (bucket, hash, value) =>
			Effect.sync(() => {
				store.set(composite(bucket, hash), JSON.stringify(value))
			}),
		delete: (bucket, hash) =>
			Effect.sync(() => {
				store.delete(composite(bucket, hash))
			}),
	}
}

const makeLayer = (backend: EdgeCacheBackend, readTimeoutMs?: number, slots?: OutboundSlotsCell) =>
	Layer.succeed(EdgeCacheService, makeEdgeCacheService(backend, readTimeoutMs, slots))

describe("EdgeCacheService.getOrCompute (no schema)", () => {
	it.live("keeps slow read-or-compute work independent across concurrent callers", () => {
		let getCalls = 0
		let computeCalls = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () =>
				Effect.gen(function* () {
					getCalls += 1
					return yield* Effect.never
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const options = { bucket: "slow", key: "shared", ttlSeconds: 30 } as const
			const compute = Effect.sync(() => {
				computeCalls += 1
				return "computed"
			})
			const results = yield* Effect.all(
				[cache.getOrCompute(options, compute), cache.getOrCompute(options, compute)],
				{ concurrency: "unbounded" },
			)

			// The service is Worker-isolate scoped. Sharing either operation here
			// would let one Cloudflare request await I/O owned by another request.
			assert.strictEqual(getCalls, 2)
			assert.strictEqual(computeCalls, 2)
			assert.deepStrictEqual(
				Arr.map(results, ({ value }) => value),
				["computed", "computed"],
			)
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(200))
	})
})

describe("EdgeCacheService.invalidate", () => {
	it.effect("swallows backend delete failures (best-effort)", () => {
		const failing: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.undefined,
			put: () => Effect.void,
			delete: () => Effect.fail(new EdgeCacheBackendError({ op: "delete", message: "kv unavailable" })),
		}
		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			// Must not fail the effect — invalidate is best-effort.
			yield* cache.invalidate({ bucket: "autumn-customer", key: "org_123" })
		}).pipe(Effect.provide(makeLayer(failing)))
	})
})

describe("EdgeCacheService.getOrCompute (with Schema.Class schema)", () => {
	it.live("keeps concurrent schema-backed computations request-local", () => {
		const backend = makeJsonRoundtripBackend()
		let computeCalls = 0

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.sleep("5 millis").pipe(
				Effect.andThen(
					Effect.sync(() => {
						computeCalls += 1
						return new CachedPayload({
							result: {
								kind: "timeseries" as const,
								source: "traces" as const,
								data: [{ bucket: "2026-04-23T22:00:00.000Z", series: { x: 5 } }],
							},
						})
					}),
				),
			)
			const opts = {
				bucket: "qe",
				key: "k-concurrent",
				ttlSeconds: 30,
				schema: CachedPayload,
			} as const
			const [a, b] = yield* Effect.all(
				[cache.getOrCompute(opts, compute), cache.getOrCompute(opts, compute)],
				{ concurrency: "unbounded" },
			)

			assert.strictEqual(computeCalls, 2)
			assert.instanceOf(a.value, CachedPayload)
			assert.instanceOf(b.value, CachedPayload)
		}).pipe(Effect.provide(makeLayer(backend)))
	})
})

describe("EdgeCacheService read deadline", () => {
	it.live("opens the breaker on interleaved timeouts, not just consecutive ones", () => {
		// The regression this exists for: the breaker used to count *consecutive*
		// timeouts and reset to zero on any single success. Production timeouts
		// arrive interleaved (measured 61 timeouts against 45 hits and 236 misses
		// over 24h), so that counter never reached its threshold and every other
		// read kept paying the full deadline. A decaying ratio remembers the run.
		//
		// Alternating timeout/success at a 60% failure rate must open it.
		let call = 0
		const store = new Map<string, unknown>()
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (bucket, hash) =>
				Effect.gen(function* () {
					call += 1
					// Odd calls hang (timeout), even calls answer — T,S,T,S,T.
					if (call % 2 === 1) return yield* Effect.never
					return store.get(`${bucket}:${hash}`)
				}),
			put: (bucket, hash, value) =>
				Effect.sync(() => {
					store.set(`${bucket}:${hash}`, value)
				}),
			delete: (bucket, hash) =>
				Effect.sync(() => {
					store.delete(`${bucket}:${hash}`)
				}),
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.succeed("computed")
			const opts = { bucket: "flappy", key: "k", ttlSeconds: 30 } as const

			for (let i = 0; i < 5; i++) {
				yield* cache.getOrCompute(opts, compute)
			}
			assert.strictEqual(call, 5, "all five reads were attempted")

			yield* cache.getOrCompute(opts, compute)
			assert.strictEqual(call, 5, "breaker opened despite the interleaved successes")
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(2000))
	})
})

describe("EdgeCacheService read breaker states", () => {
	// Each read takes the next scripted answer; past the script it answers a miss at once.
	const makeScriptedBackend = () => {
		const answers: Array<Effect.Effect<unknown>> = []
		let calls = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.suspend(() => answers[calls++] ?? Effect.undefined),
			put: () => Effect.void,
			delete: () => Effect.void,
		}
		return { backend, answers, calls: () => calls }
	}

	/** Lets forked reads reach the backend. */
	const settle = Effect.forEach(Arr.range(1, 10), () => Effect.yieldNow, { discard: true })

	/** A read that hits the 10ms service deadline. */
	const timedOutRead = (cache: ReturnType<typeof makeEdgeCacheService>) =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(cache.rawGetDetailed("b", "k"))
			yield* TestClock.adjust(10)
			return (yield* Fiber.join(fiber)).status
		})

	it.effect("lets one probe through after the window and skips the rest until it reports", () =>
		Effect.gen(function* () {
			const { backend, answers, calls } = makeScriptedBackend()
			const cache = makeEdgeCacheService(backend, 10)
			answers.push(Effect.never, Effect.never)
			assert.strictEqual(yield* timedOutRead(cache), "timeout")
			assert.strictEqual(yield* timedOutRead(cache), "timeout")
			assert.strictEqual((yield* cache.rawGetDetailed("b", "k")).status, "skipped")

			yield* TestClock.adjust(2_000)
			const probeAnswer = yield* Deferred.make<unknown>()
			answers.push(Deferred.await(probeAnswer))
			const probe = yield* Effect.forkChild(cache.rawGetDetailed("b", "k", { readTimeoutMs: 1_000 }))
			yield* settle
			assert.strictEqual(calls(), 3)
			assert.strictEqual((yield* cache.rawGetDetailed("b", "k")).status, "skipped")
			assert.strictEqual(calls(), 3)

			yield* Deferred.succeed(probeAnswer, undefined)
			assert.strictEqual((yield* Fiber.join(probe)).status, "miss")
			assert.strictEqual((yield* cache.rawGetDetailed("b", "k")).status, "miss")
			assert.strictEqual(calls(), 4)
		}),
	)
})

describe("EdgeCacheService under a cache partition", () => {
	const inPartition =
		(name: string) =>
		<A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.provideService(effect, CachePartition, name)

	// Org config, billing, flags: one entry for every caller, so an eviction by anyone reaches it.
	it.effect("reads and evicts shared state alike inside and outside a partition", () => {
		const backend = makeJsonRoundtripBackend()
		return Effect.gen(function* () {
			const cache = sharedAcrossPartitions(yield* EdgeCacheService)
			const options = { bucket: "org-config", key: "org_a", ttlSeconds: 30 }
			yield* cache.getOrCompute(options, Effect.succeed("v1"))
			assert.deepStrictEqual(
				yield* cache.getOrCompute(options, Effect.succeed("x")).pipe(inPartition("ns:checkout")),
				{ value: "v1", hit: true },
			)
			yield* cache.invalidate(options).pipe(inPartition("ns:checkout"))
			assert.isFalse((yield* cache.getOrCompute(options, Effect.succeed("v2"))).hit)

			yield* cache.rawPut("regions", "org_a", "eu", 30).pipe(inPartition("ns:checkout"))
			assert.deepStrictEqual(yield* cache.rawGet<string>("regions", "org_a"), Option.some("eu"))
			yield* cache.rawDelete("regions", "org_a")
			assert.deepStrictEqual(
				yield* cache.rawGet<string>("regions", "org_a").pipe(inPartition("ns:checkout")),
				Option.none(),
			)
		}).pipe(Effect.provide(makeLayer(backend)))
	})
})
