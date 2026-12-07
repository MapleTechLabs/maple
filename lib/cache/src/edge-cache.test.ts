import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	CachePartition,
	EdgeCacheBackendError,
	EdgeCacheIOError,
	EdgeCacheService,
	EdgeCacheWriteDeferral,
	makeEdgeCacheService,
	sharedAcrossPartitions,
	type EdgeCacheBackend,
} from "./edge-cache"
import { makeOutboundSlotsCell, trackOutboundSlot, type OutboundSlotsCell } from "./outbound-slots"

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
	it.live("fails open to computation when a backend read exceeds its deadline", () => {
		let computeCalls = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.never,
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const result = yield* cache.getOrCompute(
				{ bucket: "slow", key: "k1", ttlSeconds: 30 },
				Effect.sync(() => {
					computeCalls += 1
					return "computed"
				}),
			)

			assert.deepStrictEqual(result, { value: "computed", hit: false })
			assert.strictEqual(computeCalls, 1)
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(200))
	})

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

	it.effect("round-trips a plain object through the JSON cache backend", () => {
		const backend = makeJsonRoundtripBackend()
		let computeCalls = 0

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.sync(() => {
				computeCalls += 1
				return { hello: "world", n: 42 }
			})
			const first = yield* cache.getOrCompute({ bucket: "plain", key: "k1", ttlSeconds: 30 }, compute)
			const second = yield* cache.getOrCompute({ bucket: "plain", key: "k1", ttlSeconds: 30 }, compute)

			assert.strictEqual(computeCalls, 1)
			assert.strictEqual(first.hit, false)
			assert.deepStrictEqual(first.value, { hello: "world", n: 42 })
			assert.strictEqual(second.hit, true)
			assert.deepStrictEqual(second.value, { hello: "world", n: 42 })
		}).pipe(Effect.provide(makeLayer(backend)))
	})

	it.effect("derives the TTL from the computed value when ttlSeconds is a function", () => {
		const puts: number[] = []
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.undefined, // force a miss → always computes → always writes
			put: (_bucket, _hash, _value, ttlSeconds) =>
				Effect.sync(() => {
					puts.push(ttlSeconds)
				}),
			delete: () => Effect.void,
		}
		const ttlBySize = (value: { n: number }) => (value.n > 10 ? 300 : 15)

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			yield* cache.getOrCompute(
				{ bucket: "ttl", key: "big", ttlSeconds: ttlBySize },
				Effect.succeed({ n: 42 }),
			)
			yield* cache.getOrCompute(
				{ bucket: "ttl", key: "small", ttlSeconds: ttlBySize },
				Effect.succeed({ n: 3 }),
			)

			// The resolver runs against each freshly computed value, not a constant.
			assert.deepStrictEqual(puts, [300, 15])
		}).pipe(Effect.provide(makeLayer(backend)))
	})

	it.effect("defers cache-population writes through EdgeCacheWriteDeferral when provided", () => {
		const backend = makeJsonRoundtripBackend()
		const deferred: Array<Effect.Effect<void>> = []
		let computeCalls = 0

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const opts = { bucket: "deferred", key: "k1", ttlSeconds: 60 } as const
			const compute = Effect.sync(() => {
				computeCalls += 1
				return { ok: true }
			})

			const first = yield* cache.getOrCompute(opts, compute).pipe(
				Effect.provideService(EdgeCacheWriteDeferral, (work) =>
					Effect.sync(() => {
						deferred.push(work)
					}),
				),
			)
			assert.strictEqual(first.hit, false)
			assert.deepStrictEqual(first.value, { ok: true })
			assert.strictEqual(backend.store.size, 0)
			assert.strictEqual(deferred.length, 1)

			yield* Effect.forEach(deferred, (work) => work, { discard: true })
			assert.strictEqual(backend.store.size, 1)

			const second = yield* cache.getOrCompute(opts, compute)
			assert.strictEqual(second.hit, true)
			assert.strictEqual(computeCalls, 1)
		}).pipe(Effect.provide(makeLayer(backend)))
	})
})

describe("EdgeCacheService.rawGet", () => {
	it.live("reports hit, miss, and timeout outcomes without collapsing them", () => {
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (bucket) =>
				Effect.gen(function* () {
					if (bucket === "hit") return { value: 42 }
					if (bucket === "slow") return yield* Effect.never
					return undefined
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const hit = yield* cache.rawGetDetailed<{ value: number }>("hit", "key")
			const miss = yield* cache.rawGetDetailed("miss", "key")
			const timeout = yield* cache.rawGetDetailed("slow", "key")

			assert.strictEqual(hit.status, "hit")
			assert.isTrue(Option.isSome(hit.value))
			assert.strictEqual(miss.status, "miss")
			assert.isTrue(Option.isNone(miss.value))
			assert.strictEqual(timeout.status, "timeout")
			assert.isTrue(Option.isNone(timeout.value))
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(200))
	})

	it.effect("retains EdgeCacheIOError for backend failures", () => {
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.fail(new EdgeCacheBackendError({ op: "get", message: "kv unavailable" })),
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const error = yield* cache.rawGet("failing", "key").pipe(Effect.flip)
			assert.instanceOf(error, EdgeCacheIOError)
			assert.strictEqual(error.cause, "kv unavailable")
		}).pipe(Effect.provide(makeLayer(backend, 10)))
	})
})

describe("EdgeCacheService.invalidate", () => {
	it.effect("evicts an entry so the next getOrCompute recomputes", () => {
		const backend = makeJsonRoundtripBackend()
		let computeCalls = 0

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.sync(() => {
				computeCalls += 1
				return { n: computeCalls }
			})
			const opts = { bucket: "autumn-customer", key: "org_123", ttlSeconds: 300 }

			const first = yield* cache.getOrCompute(opts, compute)
			const cached = yield* cache.getOrCompute(opts, compute)
			// Invalidate with the SAME { bucket, key } — must hash identically and hit.
			yield* cache.invalidate({ bucket: opts.bucket, key: opts.key })
			const afterInvalidate = yield* cache.getOrCompute(opts, compute)

			assert.strictEqual(first.hit, false)
			assert.strictEqual(cached.hit, true)
			assert.strictEqual(afterInvalidate.hit, false)
			assert.strictEqual(computeCalls, 2)
			assert.deepStrictEqual(afterInvalidate.value, { n: 2 })
		}).pipe(Effect.provide(makeLayer(backend)))
	})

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
	it.effect("revives a Schema.Class instance after a JSON-roundtrip cache hit", () => {
		const backend = makeJsonRoundtripBackend()
		let computeCalls = 0

		const buildResponse = () =>
			new CachedPayload({
				result: {
					kind: "timeseries" as const,
					source: "metrics" as const,
					data: [
						{ bucket: "2026-04-23T22:00:00.000Z", series: {} },
						{ bucket: "2026-04-23T23:00:00.000Z", series: { v: 1 } },
					],
				},
			})

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.sync(() => {
				computeCalls += 1
				return buildResponse()
			})
			const first = yield* cache.getOrCompute(
				{
					bucket: "qe",
					key: "k1",
					ttlSeconds: 30,
					schema: CachedPayload,
				},
				compute,
			)
			const second = yield* cache.getOrCompute(
				{
					bucket: "qe",
					key: "k1",
					ttlSeconds: 30,
					schema: CachedPayload,
				},
				compute,
			)

			assert.strictEqual(computeCalls, 1)
			assert.strictEqual(first.hit, false)
			assert.instanceOf(first.value, CachedPayload)
			assert.strictEqual(second.hit, true)
			// A hit must be a real class instance, or the HTTP API encoder rejects it
			// with `Expected CachedPayload, got {...}`.
			assert.instanceOf(second.value, CachedPayload)
			assert.strictEqual(second.value.result.kind, "timeseries")
			if (second.value.result.kind === "timeseries") {
				assert.strictEqual(second.value.result.data.length, 2)
			}
		}).pipe(Effect.provide(makeLayer(backend)))
	})

	it.effect("treats a stale-shape cache entry as a miss and recomputes", () => {
		const backend = makeJsonRoundtripBackend()
		let computeCalls = 0

		return Effect.gen(function* () {
			// Pre-populate the cache with a value that does NOT match the schema.
			// The schema-aware decode should fail and the call should fall through
			// to the compute path, then overwrite the bad entry.
			const composite = "qe:" // bucket prefix
			const sha256Hex = (input: string): Promise<string> =>
				crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)).then((digest) => {
					const view = new Uint8Array(digest)
					let out = ""
					for (const byte of view) {
						out += Str.padStart(2, "0")(byte.toString(16))
					}
					return out
				})
			const hash = yield* Effect.promise(() => sha256Hex("k-stale"))
			backend.store.set(`${composite}${hash}`, JSON.stringify({ wrong: "shape" }))

			const cache = yield* EdgeCacheService
			const compute = Effect.sync(() => {
				computeCalls += 1
				return new CachedPayload({
					result: {
						kind: "timeseries" as const,
						source: "logs" as const,
						data: [{ bucket: "2026-04-23T22:00:00.000Z", series: { c: 7 } }],
					},
				})
			})
			const result = yield* cache.getOrCompute(
				{
					bucket: "qe",
					key: "k-stale",
					ttlSeconds: 30,
					schema: CachedPayload,
				},
				compute,
			)

			assert.strictEqual(computeCalls, 1)
			assert.strictEqual(result.hit, false)
			assert.instanceOf(result.value, CachedPayload)
		}).pipe(Effect.provide(makeLayer(backend)))
	})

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
	// A backend whose `get` hangs for the first `hangCount` calls and then
	// resolves normally — the shape of a bucket under connection pressure that
	// later recovers.
	const makeHangingThenHealthyBackend = (hangCount: number) => {
		const store = new Map<string, unknown>()
		const composite = (bucket: string, hash: string) => `${bucket}:${hash}`
		let getCalls = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (bucket, hash) =>
				Effect.gen(function* () {
					getCalls += 1
					if (getCalls <= hangCount) return yield* Effect.never
					return store.get(composite(bucket, hash))
				}),
			put: (bucket, hash, value) =>
				Effect.sync(() => {
					store.set(composite(bucket, hash), value)
				}),
			delete: (bucket, hash) =>
				Effect.sync(() => {
					store.delete(composite(bucket, hash))
				}),
		}
		return { backend, store, getCalls: () => getCalls }
	}

	// A backend whose reads take `readDelayMs` — slower than a tight service
	// deadline, well inside a generous per-call one.
	const makeSlowReadBackend = (readDelayMs: number): EdgeCacheBackend => {
		const store = new Map<string, unknown>()
		const composite = (bucket: string, hash: string) => `${bucket}:${hash}`
		return {
			name: "memory",
			get: (bucket, hash) =>
				Effect.gen(function* () {
					yield* Effect.sleep(readDelayMs)
					return store.get(composite(bucket, hash))
				}),
			put: (bucket, hash, value) =>
				Effect.sync(() => {
					store.set(composite(bucket, hash), value)
				}),
			delete: (bucket, hash) =>
				Effect.sync(() => {
					store.delete(composite(bucket, hash))
				}),
		}
	}

	it.live("abandons a read slower than the service deadline", () => {
		// Baseline for the next test: at the service default this read never lands,
		// so the stored entry is invisible and the value is recomputed.
		const backend = makeSlowReadBackend(60)

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const opts = { bucket: "slow-default", key: "k", ttlSeconds: 30 } as const
			yield* cache.getOrCompute(opts, Effect.succeed("first"))
			const second = yield* cache.getOrCompute(opts, Effect.succeed("recomputed"))

			assert.deepStrictEqual(second, { value: "recomputed", hit: false })
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(2000))
	})

	it.live("lets a call override the service deadline and wait for the read", () => {
		// Same backend, same 10ms service default — only the per-call override
		// differs, and it is what turns the miss above into a hit.
		const backend = makeSlowReadBackend(60)

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const opts = { bucket: "slow-override", key: "k", ttlSeconds: 30, readTimeoutMs: 500 } as const
			yield* cache.getOrCompute(opts, Effect.succeed("first"))
			const second = yield* cache.getOrCompute(opts, Effect.succeed("recomputed"))

			assert.deepStrictEqual(second, { value: "first", hit: true })
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(2000))
	})

	it.live("stops reading a bucket whose reads keep timing out, then resumes after a success", () => {
		// Two timeouts take the decaying ratio past the open threshold (0.556) and
		// meet the minimum sample count, so the third call must not issue a read at
		// all — that read would only occupy a connection slot the rest of the
		// request needs.
		//
		// Two rather than three is load-bearing, not a tuning nudge: the requests
		// that actually suffer this contention make exactly two cache reads, so a
		// three-sample gate could never close in time to protect them. At three
		// this breaker never fired in production at all.
		const { backend, getCalls } = makeHangingThenHealthyBackend(3)

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const compute = Effect.succeed("computed")
			const opts = { bucket: "hot", key: "k", ttlSeconds: 30 } as const

			yield* cache.getOrCompute(opts, compute)
			yield* cache.getOrCompute(opts, compute)
			assert.strictEqual(getCalls(), 2, "both reads were attempted and timed out")

			yield* cache.getOrCompute(opts, compute)
			assert.strictEqual(getCalls(), 2, "breaker skipped the read instead of issuing it")
		}).pipe(Effect.provide(makeLayer(backend, 10)), Effect.timeout(2000))
	})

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

	it.live("skips the read when outbound slots are held and the bucket opts in", () => {
		const slots = makeOutboundSlotsCell()
		let getCalls = 0
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () =>
				Effect.sync(() => {
					getCalls += 1
					return { cached: true }
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		}

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			slots.acquire()

			// Opted-in bucket under pressure: no read, straight to compute.
			const skipped = yield* cache.getOrCompute(
				{ bucket: "cfg", key: "k", ttlSeconds: 30, skipReadWhenSlotsHeld: true },
				Effect.succeed("computed"),
			)
			assert.deepStrictEqual(skipped, { value: "computed", hit: false })
			assert.strictEqual(getCalls, 0)

			// The same pressure leaves a bucket that did NOT opt in untouched.
			const read = yield* cache.getOrCompute(
				{ bucket: "qe", key: "k", ttlSeconds: 30 },
				Effect.succeed("computed"),
			)
			assert.strictEqual(getCalls, 1)
			assert.strictEqual(read.hit, true)

			// Pressure gone: the opted-in bucket reads again.
			slots.release()
			yield* cache.getOrCompute(
				{ bucket: "cfg", key: "k", ttlSeconds: 30, skipReadWhenSlotsHeld: true },
				Effect.succeed("computed"),
			)
			assert.strictEqual(getCalls, 2)
		}).pipe(Effect.provide(makeLayer(backend, 50, slots)), Effect.timeout(2000))
	})

	it.live("counts an abandoned read as a held slot until the backend settles", () => {
		const slots = makeOutboundSlotsCell()
		let getCalls = 0
		let settleFirstRead: (() => void) | undefined
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () =>
				Effect.suspend(() => {
					getCalls += 1
					if (getCalls === 1) {
						// Hangs past the deadline; the test settles it explicitly later —
						// the shape of an uncancellable cache.match that resolves long
						// after the read abandoned it.
						return Effect.callback<undefined>((resume) => {
							settleFirstRead = () => resume(Effect.undefined)
						})
					}
					return Effect.undefined
				}),
			put: () => Effect.void,
			delete: () => Effect.void,
		}
		const opts = { bucket: "cfg", key: "k", ttlSeconds: 30, skipReadWhenSlotsHeld: true } as const

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService

			// No pressure yet, so the opted-in bucket reads — and the read hangs.
			const first = yield* cache.getOrCompute(opts, Effect.succeed("computed"))
			assert.strictEqual(first.hit, false)
			assert.strictEqual(getCalls, 1)
			assert.strictEqual(slots.held(), 1, "abandoned read still holds its slot")

			// The zombie alone is pressure: the next read is skipped, not issued.
			yield* cache.getOrCompute(opts, Effect.succeed("computed"))
			assert.strictEqual(getCalls, 1)

			// Once the underlying read finally settles, the slot frees and reads resume.
			settleFirstRead?.()
			// Macrotask hop: the release is chained a few microtasks behind the settle.
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
			assert.strictEqual(slots.held(), 0)
			yield* cache.getOrCompute(opts, Effect.succeed("computed"))
			assert.strictEqual(getCalls, 2)
		}).pipe(Effect.provide(makeLayer(backend, 10, slots)), Effect.timeout(2000))
	})

	it.effect("trackOutboundSlot holds the slot for exactly the effect's lifetime", () => {
		const slots = makeOutboundSlotsCell()
		return Effect.gen(function* () {
			const during = yield* trackOutboundSlot(
				Effect.sync(() => slots.held()),
				slots,
			)
			assert.strictEqual(during, 1)
			assert.strictEqual(slots.held(), 0)

			// Released on failure too.
			yield* trackOutboundSlot(Effect.fail("boom" as const), slots).pipe(Effect.flip)
			assert.strictEqual(slots.held(), 0)
		})
	})

	it.live("keeps serving hits from a bucket that never times out", () => {
		// Guards against the breaker firing on a healthy bucket: with no timeouts
		// the failure ratio stays at zero, so it can never reach the open
		// threshold no matter how many reads the bucket serves.
		const { backend } = makeHangingThenHealthyBackend(0)

		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			yield* cache.getOrCompute({ bucket: "warm", key: "k", ttlSeconds: 30 }, Effect.succeed("v"))
			for (let i = 0; i < 5; i++) {
				const result = yield* cache.getOrCompute(
					{ bucket: "warm", key: "k", ttlSeconds: 30 },
					Effect.succeed("recomputed"),
				)
				assert.deepStrictEqual(result, { value: "v", hit: true })
			}
		}).pipe(Effect.provide(makeLayer(backend, 50)), Effect.timeout(2000))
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

	it.effect("ignores the late answer of a read that began before the breaker opened", () =>
		Effect.gen(function* () {
			const { backend, answers, calls } = makeScriptedBackend()
			const cache = makeEdgeCacheService(backend, 10)
			const lateAnswer = yield* Deferred.make<unknown>()
			answers.push(Deferred.await(lateAnswer), Effect.never, Effect.never)
			const slow = yield* Effect.forkChild(cache.rawGetDetailed("b", "k", { readTimeoutMs: 1_000 }))
			yield* settle
			assert.strictEqual(yield* timedOutRead(cache), "timeout")
			assert.strictEqual(yield* timedOutRead(cache), "timeout")

			yield* Deferred.succeed(lateAnswer, undefined)
			assert.strictEqual((yield* Fiber.join(slow)).status, "miss")
			assert.strictEqual((yield* cache.rawGetDetailed("b", "k")).status, "skipped")
			assert.strictEqual(calls(), 3)
		}),
	)

	it.effect("admits a new probe when the last one never reports within its lease", () =>
		Effect.gen(function* () {
			const { backend, answers, calls } = makeScriptedBackend()
			const cache = makeEdgeCacheService(backend, 10)
			answers.push(Effect.never, Effect.never)
			yield* timedOutRead(cache)
			yield* timedOutRead(cache)
			yield* TestClock.adjust(2_000)
			// The probe's request is interrupted before it can report.
			const probe = yield* Effect.forkChild(cache.rawGetDetailed("b", "k", { readTimeoutMs: 1_000 }))
			answers.push(Effect.never)
			yield* settle
			yield* Fiber.interrupt(probe)
			assert.strictEqual((yield* cache.rawGetDetailed("b", "k")).status, "skipped")
			yield* TestClock.adjust(3_000)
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

	it.effect("never serves one partition's answer to another, or to an unpartitioned read", () => {
		const backend = makeJsonRoundtripBackend()
		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const read = (answer: string) =>
				cache
					.getOrCompute(
						{ bucket: "qe", key: "org_a:traces", ttlSeconds: 30 },
						Effect.succeed(answer),
					)
					.pipe(Effect.map((result) => [result.value, result.hit] as const))

			assert.deepStrictEqual(yield* read("everything"), ["everything", false])
			assert.deepStrictEqual(yield* read("checkout only").pipe(inPartition("ns:checkout")), [
				"checkout only",
				false,
			])
			assert.deepStrictEqual(yield* read("search only").pipe(inPartition("ns:search")), [
				"search only",
				false,
			])
			// Each reads back its own entry.
			assert.deepStrictEqual(yield* read("x"), ["everything", true])
			assert.deepStrictEqual(yield* read("x").pipe(inPartition("ns:checkout")), ["checkout only", true])
			assert.deepStrictEqual(yield* read("x").pipe(inPartition("ns:search")), ["search only", true])
			assert.strictEqual(backend.store.size, 3)
		}).pipe(Effect.provide(makeLayer(backend)))
	})

	it.effect("files raw entries per partition too", () => {
		const backend = makeJsonRoundtripBackend()
		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			yield* cache.rawPut("buckets", "abc123", "everything", 30)
			yield* cache.rawPut("buckets", "abc123", "checkout only", 30).pipe(inPartition("ns:checkout"))

			assert.deepStrictEqual(
				yield* cache.rawGet<string>("buckets", "abc123"),
				Option.some("everything"),
			)
			assert.deepStrictEqual(
				yield* cache.rawGet<string>("buckets", "abc123").pipe(inPartition("ns:checkout")),
				Option.some("checkout only"),
			)
			assert.deepStrictEqual(
				yield* cache.rawGet<string>("buckets", "abc123").pipe(inPartition("ns:search")),
				Option.none(),
			)
		}).pipe(Effect.provide(makeLayer(backend)))
	})

	it.effect("evicts only inside the partition the eviction was made in", () => {
		const backend = makeJsonRoundtripBackend()
		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			const options = { bucket: "qe", key: "org_a:traces", ttlSeconds: 30 }
			yield* cache.getOrCompute(options, Effect.succeed("everything"))
			yield* cache
				.getOrCompute(options, Effect.succeed("checkout only"))
				.pipe(inPartition("ns:checkout"))

			yield* cache.invalidate(options).pipe(inPartition("ns:checkout"))

			assert.isTrue((yield* cache.getOrCompute(options, Effect.succeed("x"))).hit)
			assert.isFalse(
				(yield* cache.getOrCompute(options, Effect.succeed("x")).pipe(inPartition("ns:checkout")))
					.hit,
			)
		}).pipe(Effect.provide(makeLayer(backend)))
	})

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

	it.effect("keeps a raw key safe for a backend that writes it into a path", () => {
		const keys: Array<string> = []
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: () => Effect.undefined,
			put: (_bucket, key) => Effect.sync(() => void keys.push(key)),
			delete: () => Effect.void,
		}
		return Effect.gen(function* () {
			const cache = yield* EdgeCacheService
			yield* cache.rawPut("buckets", "abc123", 1, 30).pipe(inPartition("ns:a/b ?#'%"))
			assert.match(keys[0] ?? "", /^p-[0-9a-f]{32}-abc123$/)
		}).pipe(Effect.provide(makeLayer(backend)))
	})
})
