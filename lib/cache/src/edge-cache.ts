// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import {
	Number as Num,
	Clock,
	Config,
	Context,
	Effect,
	Fiber,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { CacheBackend, type EdgeCacheBackend, type EdgeCacheBackendError } from "./cache-backend"
import { isolateOutboundSlots, trackOutboundSlot, type OutboundSlotsCell } from "./outbound-slots"

export { CacheBackend, type EdgeCacheBackend, EdgeCacheBackendError } from "./cache-backend"

export class EdgeCacheIOError extends Schema.TaggedError<EdgeCacheIOError>()(
	"@maple/cache/EdgeCacheIOError",
	{
		op: Schema.Literals(["get", "put", "delete"]),
		bucket: Schema.String,
		key: Schema.String,
		cause: Schema.String,
	},
) {
	override get message(): string {
		return `Edge cache ${this.op} failed for ${this.bucket}/${this.key}: ${this.cause}`
	}
}

const toIOError =
	(bucket: string, key: string) =>
	(error: EdgeCacheBackendError): EdgeCacheIOError =>
		new EdgeCacheIOError({ op: error.op, bucket, key, cause: error.message })

/**
 * A partition every cache key of the fiber in progress is filed under. A request that sees only
 * part of what the keys name sets one, so its answers are never served to, or taken from, anyone
 * else. Shared state opts out with {@link sharedAcrossPartitions}.
 */
export class CachePartition extends Context.Reference<string | undefined>("@maple/cache/CachePartition", {
	defaultValue: () => undefined,
}) {}

/** Runs a cache call outside the fiber's partition. */
export const unpartitioned = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.provideService(effect, CachePartition, undefined)

/**
 * How cache-population writes are scheduled after a miss computes its value.
 *
 * Defaults to running inline (`(effect) => effect`) so tests, crons, and non-HTTP
 * callers observe populated entries immediately. HTTP entrypoints provide a
 * deferral delegating to `AfterResponse` (Cloudflare `waitUntil`), moving cache
 * puts off the response critical path while keeping the isolate alive until they land.
 */
export class EdgeCacheWriteDeferral extends Context.Reference<
	(effect: Effect.Effect<void>) => Effect.Effect<void>
>("@maple/cache/EdgeCacheWriteDeferral", {
	defaultValue: () => (effect) => effect,
}) {}

export interface EdgeCacheGetOrComputeOptions<A = unknown, I = unknown> {
	readonly bucket: string
	readonly key: string
	/** Cache TTL (seconds), or a function deriving it from the computed value — run once on write, never on a hit. */
	readonly ttlSeconds: number | ((value: A) => number)
	/**
	 * Optional codec used to (a) encode the value into a JSON-safe form before
	 * `backend.put`, and (b) decode the cached bytes back into the original
	 * shape on `backend.get`. Required when the cached value is a
	 * `Schema.Class` instance or contains branded/transformed fields, since the
	 * Workers cache backend round-trips through `JSON.stringify` /
	 * `response.json()` and would otherwise return a plain object that fails
	 * downstream schema-typed boundaries (e.g. HTTP success encoding).
	 *
	 * Decode failures are treated as a cache miss (recompute + overwrite) so
	 * that a deploy with an incompatible schema change cannot poison reads.
	 * Encode failures fail loud — they indicate a programmer bug.
	 */
	readonly schema?: Schema.Codec<A, I>
	/**
	 * Override the read deadline for this call, in ms. Defaults to the service's.
	 *
	 * Worth setting when this entry's `compute` is expensive relative to waiting:
	 * the deadline's whole premise is that abandoning a read is cheap, and that
	 * only holds when `compute` was going to open a connection anyway. See
	 * `DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS`.
	 */
	readonly readTimeoutMs?: number
	/**
	 * Skip the backend read whenever outbound I/O is already holding one of the
	 * runtime's connection slots (see `OutboundSlotsCell`), and go straight to
	 * `compute`.
	 *
	 * Opt in when `compute` is cheap relative to the read gamble. A read issued
	 * while a slot is held is the read most likely to queue past its deadline —
	 * and an abandoned read is worse than no read, because `cache.match()` is
	 * not cancellable and keeps its slot until it settles. For a bucket whose
	 * `compute` is a ~20ms indexed row lookup, betting a 40ms deadline plus a
	 * possible held slot to save that lookup never pays.
	 *
	 * This is the deterministic sibling of the timeout-rate breaker below, and
	 * the only protection available to buckets whose reads land one-per-isolate
	 * — the breaker needs samples those buckets can never accumulate.
	 */
	readonly skipReadWhenSlotsHeld?: boolean
	/**
	 * `false` records no span for this call. For a caller that reads many entries at once and reports
	 * its own hit count; `compute` keeps its spans, under the caller's.
	 */
	readonly recordSpan?: boolean
}

export interface EdgeCacheResult<A> {
	readonly value: A
	readonly hit: boolean
}

export interface EdgeCacheInvalidateOptions {
	readonly bucket: string
	readonly key: string
}

export type EdgeCacheReadStatus = "hit" | "miss" | "timeout" | "skipped"

export interface EdgeCacheReadResult<A> {
	readonly status: EdgeCacheReadStatus
	readonly value: Option.Option<A>
	readonly readMs: number
}

export interface EdgeCacheServiceApi {
	readonly getOrCompute: <A, E, R, I = unknown>(
		options: EdgeCacheGetOrComputeOptions<A, I>,
		compute: Effect.Effect<A, E, R>,
	) => Effect.Effect<EdgeCacheResult<A>, E, R>
	/**
	 * Evict a `getOrCompute` entry. Pass the SAME `{ bucket, key }` used to
	 * populate it — `invalidate` derives the storage hash identically
	 * (`sha256Hex(key)`), so the keys line up. Best-effort: a backend delete
	 * failure is logged and swallowed (the entry simply expires via its TTL).
	 */
	readonly invalidate: (options: EdgeCacheInvalidateOptions) => Effect.Effect<void>
	/** `readTimeoutMs` overrides the service's read deadline, as on `getOrCompute`. */
	readonly rawGetDetailed: <A>(
		bucket: string,
		key: string,
		options?: { readonly readTimeoutMs?: number },
	) => Effect.Effect<EdgeCacheReadResult<A>, EdgeCacheIOError>
	readonly rawGet: <A>(bucket: string, key: string) => Effect.Effect<Option.Option<A>, EdgeCacheIOError>
	readonly rawPut: (
		bucket: string,
		key: string,
		value: unknown,
		ttlSeconds: number,
	) => Effect.Effect<void, EdgeCacheIOError>
	/** Evict a `rawPut` entry by the same raw key. */
	readonly rawDelete: (bucket: string, key: string) => Effect.Effect<void, EdgeCacheIOError>
}

const sha256Hex = async (input: string): Promise<string> => {
	const bytes = new TextEncoder().encode(input)
	const digest = await crypto.subtle.digest("SHA-256", bytes)
	const view = new Uint8Array(digest)
	let out = ""
	for (const byte of view) {
		out = `${out}${Str.padStart(2, "0")(byte.toString(16))}`
	}
	return out
}

/**
 * Deadline for a single backend read before it is abandoned and treated as a
 * miss.
 *
 * Sized from prod telemetry (`cache.read_ms` on `EdgeCacheService.getOrCompute`,
 * 7 days), which is sharply bimodal rather than long-tailed:
 *
 *   <10ms   3170 reads     40-80ms      6 reads
 *   10-20ms  623 reads     80-150ms    12 reads
 *   20-40ms   65 reads     150-249ms    8 reads
 *   >=249ms 1255 reads (1145 of them abandoned at the deadline)
 *
 * A read that is going to succeed has done so by ~20ms; the 40-249ms band holds
 * 26 reads out of ~5,100 (0.5%). Reads past that are hung, not slow, so the old
 * 250ms deadline bought almost no extra hits and charged the full 250ms to every
 * hung read — 22% of all reads. 40ms sits above the real read distribution and
 * below the hang floor.
 *
 * The gap is empty because of how Cloudflare meters connections, not because
 * the cache is bimodally slow: `cache.match()` counts against the Worker's
 * six-simultaneous-connection limit while it waits for response headers, and a
 * seventh call is queued until one of the six gets its headers. So a read
 * either finds a free slot and returns in ~10ms, or it queues behind whatever
 * holds the slots — usually warehouse `fetch()` calls, which take 110ms to
 * several seconds to return headers. There is no middle. Measured: reads issued
 * while a warehouse query is in flight time out 29.9% of the time vs 16.6%
 * otherwise, and the rate climbs with the number of cache reads in the request
 * (1 read 8.4%, 4 reads 35.9%).
 *
 * Lowering this deadline therefore costs almost no hits: a queued read was
 * never going to arrive at 45ms. It does NOT fix the queueing itself.
 * https://developers.cloudflare.com/workers/platform/limits/
 *
 * The deadline's premise is that abandoning a read is cheap. That holds only
 * when `compute` was going to open a connection anyway — and it is false in the
 * worst case, because `Promise.race` cannot cancel the loser and a Workers
 * `cache.match()` is not cancellable at all. An abandoned read keeps its
 * connection slot until it finally resolves, so `compute` opens a *seventh*
 * connection and queues behind the read we just gave up on. Measured over 7
 * days: reads that completed cost a span p50 of 26ms on the org-config bucket,
 * reads abandoned at this deadline cost 2547ms — same compute, 98x apart.
 *
 * Two mitigations follow from that, both below: `readTimeoutMs` lets a caller
 * whose `compute` is expensive wait longer, and `READ_BREAKER_*` stops issuing
 * reads on a bucket that is timing out, since each one is a slot the rest of
 * the request cannot use.
 */
export const DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS = 40

/**
 * Per-bucket timeout-rate breaker: how long to skip reads for, and the decaying
 * failure ratio that opens the skip.
 *
 * At a high timeout rate the reads are not merely useless, they are actively
 * harmful: each abandoned `cache.match()` holds one of the Worker's six
 * connection slots until it resolves, which is what makes the sibling reads
 * time out in the first place. Skipping is therefore self-correcting — fewer
 * reads in flight, fewer slots held, and the next read after the window has a
 * free slot to land in.
 *
 * This was a count of *consecutive* timeouts that any single success reset to
 * zero. That is memoryless at exactly the rates seen in production — measured
 * over 24h on `caches.default`: 61 timeouts against 45 hits and 236 misses, so
 * roughly one read in five, arriving interleaved rather than in runs. The
 * breaker opened, waited its window, let one read through, saw it succeed,
 * reset to zero, and paid two more full deadlines before opening again. It
 * never converged, and timeouts still cost a span p50 of 12,936ms.
 *
 * An exponentially-weighted ratio keeps the history a run-counter throws away.
 * Recovery is still fast but no longer free: from a saturated ratio of 1.0 a
 * successful probe decays it to 0.67, then 0.44 — two good reads to close,
 * versus one under the old rule.
 */
const READ_BREAKER_WINDOW_MS = 2_000
/** Weight of the newest outcome in the EWMA. 1/3 → ~2 successes to recover. */
const READ_BREAKER_DECAY = Num.divideUnsafe(1, 3)
/** Ratio at or above which the bucket stops being read. */
const READ_BREAKER_OPEN_RATIO = 0.5
/**
 * Outcomes required before the ratio may open the breaker, so one unlucky first
 * read on a cold bucket cannot skip the next window on a sample size of one.
 *
 * Two, not three: at three this breaker had **never fired in production** — zero
 * spans with `cache.read_status = "skipped"` across 137 reads sitting at a 33.6%
 * timeout rate. The requests that actually suffer make exactly two cache reads
 * (measured: 46 of 46 two-read requests lost one read to the deadline, while 36
 * of 36 one-read requests lost none), so a three-sample gate could never close in
 * time to protect the very shape it exists for. One unlucky read still cannot
 * open it alone.
 */
const READ_BREAKER_MIN_SAMPLES = 2

/**
 * One bucket's breaker. `epoch` changes on every transition, and a read reports
 * under the epoch it was admitted in: one admitted before the breaker opened
 * cannot close it, and a probe's outcome alone decides the half-open state.
 */
type ReadBreakerState =
	| { readonly _tag: "Closed"; readonly epoch: number; readonly ratio: number; readonly samples: number }
	| { readonly _tag: "Open"; readonly epoch: number; readonly ratio: number; readonly until: number }
	| {
			readonly _tag: "HalfOpen"
			readonly epoch: number
			readonly ratio: number
			readonly probeUntil: number
	  }

const CLOSED_BREAKER: ReadBreakerState = { _tag: "Closed", epoch: 0, ratio: 0, samples: 0 }

/**
 * Build an `EdgeCacheServiceApi` against a specific backend. Exported for
 * tests so they can substitute a fake backend (e.g. a JSON-roundtripping one)
 * without going through `detectWorkersCache`.
 */
export const makeEdgeCacheService = (
	backend: EdgeCacheBackend,
	readTimeoutMs = DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS,
	slots: OutboundSlotsCell = isolateOutboundSlots,
): EdgeCacheServiceApi => {
	const boundedReadTimeoutMs = Number.isFinite(readTimeoutMs)
		? Num.ReducerMax.combine(1, Math.floor(readTimeoutMs))
		: DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS
	// Per-bucket timeout-rate state for the read breaker. Isolate-scoped and
	// intentionally plain data: never an in-flight Promise or I/O handle, which
	// could not be shared across requests (see the note in `getOrCompute`).
	const readBreaker = new Map<string, ReadBreakerState>()

	/**
	 * The epoch a read may report its outcome under, or undefined to skip it.
	 * Past an open window exactly one probe is let through; another is admitted
	 * only if that one never reports within its lease.
	 */
	const admitRead = (bucket: string, nowMs: number, timeoutMs: number): number | undefined => {
		const state = readBreaker.get(bucket) ?? CLOSED_BREAKER
		if (state._tag === "Closed") return state.epoch
		if (nowMs < (state._tag === "Open" ? state.until : state.probeUntil)) return undefined
		const epoch = Num.increment(state.epoch)
		readBreaker.set(bucket, {
			_tag: "HalfOpen",
			epoch,
			ratio: state.ratio,
			probeUntil: Num.sum(Num.sum(nowMs, timeoutMs), READ_BREAKER_WINDOW_MS),
		})
		return epoch
	}

	/** Fold a read's outcome into the ratio, unless the breaker moved on since it was admitted. */
	const recordReadOutcome = (bucket: string, epoch: number, timedOut: boolean, nowMs: number): void => {
		const state = readBreaker.get(bucket) ?? CLOSED_BREAKER
		if (state.epoch !== epoch || state._tag === "Open") return
		const ratio = Num.sum(
			state.ratio,
			Num.multiply(READ_BREAKER_DECAY, Num.subtract(timedOut ? 1 : 0, state.ratio)),
		)
		// A "have we seen enough yet" gate, not a running total, so it is capped.
		const samples =
			state._tag === "Closed"
				? Num.ReducerMin.combine(Num.increment(state.samples), READ_BREAKER_MIN_SAMPLES)
				: READ_BREAKER_MIN_SAMPLES
		const open = samples >= READ_BREAKER_MIN_SAMPLES && ratio >= READ_BREAKER_OPEN_RATIO
		readBreaker.set(
			bucket,
			open
				? {
						_tag: "Open",
						epoch: Num.increment(epoch),
						ratio,
						until: Num.sum(nowMs, READ_BREAKER_WINDOW_MS),
					}
				: {
						_tag: "Closed",
						epoch: state._tag === "Closed" ? epoch : Num.increment(epoch),
						ratio,
						samples,
					},
		)
	}

	const readBackend = (
		bucket: string,
		key: string,
		nowMs: number,
		timeoutMs: number,
	): Effect.Effect<{ readonly value: unknown; readonly timedOut: boolean }, EdgeCacheBackendError> =>
		Effect.gen(function* () {
			// The slot is held until the UNDERLYING read settles, not until the race
			// does: an abandoned `cache.match()` cannot be cancelled and keeps its
			// connection slot long after the deadline gave up on it. The read runs in
			// a detached fiber that the deadline abandons rather than interrupts, so
			// `slots.held()` reflects that zombie for exactly as long as it is real.
			// Acquire and fork as one step, so an interrupt between them cannot leak the slot.
			const read = yield* Effect.uninterruptible(
				Effect.sync(() => slots.acquire()).pipe(
					Effect.andThen(
						Effect.interruptible(backend.get(bucket, key, nowMs)).pipe(
							Effect.ensuring(Effect.sync(() => slots.release())),
							Effect.forkDetach,
						),
					),
				),
			)
			return yield* Fiber.join(read).pipe(
				Effect.map((value) => ({ value, timedOut: false as const })),
				Effect.timeoutOrElse({
					duration: timeoutMs,
					orElse: () => Effect.succeed({ value: undefined, timedOut: true as const }),
				}),
			)
		})

	// `key` as the fiber's partition files it. The partition is hashed, so the result is as safe in a
	// backend's storage key as `key` was.
	const partitioned = Effect.fnUntraced(function* (key: string) {
		const partition = yield* CachePartition
		if (partition === undefined) return key
		const prefix = yield* Effect.promise(() => sha256Hex(partition))
		return `p-${Str.slice(0, 32)(prefix)}-${key}`
	})

	const resolveReadTimeoutMs = (override: number | undefined): number =>
		override !== undefined && Number.isFinite(override)
			? Num.ReducerMax.combine(1, Math.floor(override))
			: boundedReadTimeoutMs
	const readOrCompute = Effect.fnUntraced(function* <A, E, R, I = unknown>(
		options: EdgeCacheGetOrComputeOptions<A, I>,
		compute: Effect.Effect<A, E, R>,
	) {
		// Without a span of its own, the call must not write onto the caller's.
		const annotate = (attributes: Record<string, unknown>) =>
			options.recordSpan === false ? Effect.void : Effect.annotateCurrentSpan(attributes)
		const filedKey = yield* partitioned(options.key)
		const hash = yield* Effect.promise(() => sha256Hex(filedKey))
		yield* annotate({
			"cache.bucket": options.bucket,
			"cache.backend": backend.name,
			"cache.hit": false,
			"cache.outcome": "pending",
			"cache.read_ms": 0,
			"cache.read_status": "pending",
			"cache.read_timed_out": false,
		})

		// Do not share an in-flight Effect, Deferred, or Promise here. This
		// service lives for the Worker isolate, while Cloudflare I/O objects are
		// owned by the request that created them. A follower request awaiting a
		// leader's effect can fail with "Cannot perform I/O on behalf of a
		// different request". Independent cold misses are safe; later calls still
		// converge through the cache backend.
		const writeValue = Effect.fnUntraced(function* (value: A) {
			const stored: unknown = options.schema
				? // oxlint-disable-next-line maple/no-effect-or-die -- the value was produced by this schema's own decode
					yield* Schema.encodeUnknownEffect(options.schema)(value).pipe(Effect.orDie)
				: value
			const ttlSeconds =
				typeof options.ttlSeconds === "function" ? options.ttlSeconds(value) : options.ttlSeconds
			const writeNowMs = yield* Clock.currentTimeMillis
			yield* trackOutboundSlot(
				backend
					.put(options.bucket, hash, stored, ttlSeconds, writeNowMs)
					.pipe(Effect.mapError(toIOError(options.bucket, options.key))),
				slots,
			).pipe(
				Effect.tapError((error) =>
					Effect.logWarning("Edge cache put failed; continuing without cache").pipe(
						Effect.annotateLogs({
							bucket: options.bucket,
							key: options.key,
							hash,
							error: String(error),
						}),
					),
				),
				Effect.ignore,
			)
		})

		const body = Effect.gen(function* () {
			const readStartedAt = yield* Clock.currentTimeMillis
			const nowMs = readStartedAt
			const timeoutMs = resolveReadTimeoutMs(options.readTimeoutMs)
			yield* annotate({ "cache.read_timeout_ms": timeoutMs })
			// Both gates are checked before the read, not after: the point is to NOT
			// occupy a connection slot on a bucket that is currently failing to
			// return one.
			const slotsHeld = slots.held()
			const skipForSlots = options.skipReadWhenSlotsHeld === true && slotsHeld > 0
			const epoch = skipForSlots ? undefined : admitRead(options.bucket, nowMs, timeoutMs)
			const skipRead = epoch === undefined
			const skipForBreaker = skipRead && !skipForSlots
			yield* annotate({ "cache.slots_held": slotsHeld })
			if (skipRead) {
				yield* annotate({
					"cache.skip_reason": skipForBreaker ? "breaker" : "slots_held",
				})
			}
			const read = skipRead
				? { value: undefined, timedOut: false as const }
				: yield* readBackend(options.bucket, hash, nowMs, timeoutMs).pipe(
						Effect.mapError(toIOError(options.bucket, options.key)),
						Effect.tapError((error) =>
							Effect.logWarning("Edge cache get failed; treating as miss").pipe(
								Effect.annotateLogs({
									bucket: options.bucket,
									key: options.key,
									hash,
									error: String(error),
								}),
							),
						),
						Effect.orElseSucceed(() => ({ value: undefined, timedOut: false as const })),
					)
			const readEndedAt = yield* Clock.currentTimeMillis
			const readMs = Num.subtract(readEndedAt, readStartedAt)
			if (epoch !== undefined) recordReadOutcome(options.bucket, epoch, read.timedOut, readEndedAt)
			yield* annotate({
				"cache.read_ms": readMs,
				"cache.read_status": skipRead
					? "skipped"
					: read.timedOut
						? "timeout"
						: read.value === undefined
							? "miss"
							: "hit",
				"cache.read_timed_out": read.timedOut,
			})

			if (read.value !== undefined) {
				if (options.schema) {
					const decoded = yield* Schema.decodeUnknownEffect(options.schema)(read.value).pipe(
						Effect.tapError((error) =>
							Effect.logWarning("Edge cache decode failed; treating as miss").pipe(
								Effect.annotateLogs({
									bucket: options.bucket,
									key: options.key,
									hash,
									error: String(error),
								}),
							),
						),
						Effect.option,
					)
					if (Option.isSome(decoded)) {
						yield* annotate({ "cache.hit": true, "cache.outcome": "hit" })
						return { value: decoded.value, hit: true }
					}
					// Fall through to recompute on decode failure (poisoned/stale entry).
					yield* annotate({ "cache.read_status": "decode_miss" })
				} else {
					const value = read.value as A
					yield* annotate({ "cache.hit": true, "cache.outcome": "hit" })
					return { value, hit: true }
				}
			}

			const value = yield* compute
			// Keep `getOrCompute` writes synchronous: security-sensitive caches (such as org
			// membership lookups) rely on the write completing before the response returns so
			// a deferred write can never race ahead of and undo a subsequent invalidation.
			yield* writeValue(value)
			yield* annotate({ "cache.outcome": "miss" })
			return { value, hit: false }
		})

		return yield* body
	})

	const getOrCompute = <A, E, R, I = unknown>(
		options: EdgeCacheGetOrComputeOptions<A, I>,
		compute: Effect.Effect<A, E, R>,
	): Effect.Effect<EdgeCacheResult<A>, E, R> =>
		options.recordSpan === false
			? readOrCompute(options, compute)
			: readOrCompute(options, compute).pipe(Effect.withSpan("EdgeCacheService.getOrCompute"))

	const invalidate = Effect.fn("EdgeCacheService.invalidate")(function* (
		options: EdgeCacheInvalidateOptions,
	) {
		const filedKey = yield* partitioned(options.key)
		const hash = yield* Effect.promise(() => sha256Hex(filedKey))
		yield* backend.delete(options.bucket, hash).pipe(
			Effect.mapError(toIOError(options.bucket, options.key)),
			Effect.tapError((error) =>
				Effect.logWarning("Edge cache delete failed; entry will expire via TTL").pipe(
					Effect.annotateLogs({
						bucket: options.bucket,
						key: options.key,
						hash,
						error: String(error),
					}),
				),
			),
			Effect.ignore,
		)
	})

	const rawGetDetailed = Effect.fn("EdgeCache.rawGetDetailed")(function* <A>(
		bucket: string,
		givenKey: string,
		options?: { readonly readTimeoutMs?: number },
	) {
		const key = yield* partitioned(givenKey)
		yield* Effect.annotateCurrentSpan({
			"cache.bucket": bucket,
			"cache.hit": false,
			"cache.read_ms": 0,
			"cache.read_timed_out": false,
			"cache.slots_held": slots.held(),
		})
		const readStartedAt = yield* Clock.currentTimeMillis
		const nowMs = readStartedAt
		const timeoutMs = resolveReadTimeoutMs(options?.readTimeoutMs)
		const epoch = admitRead(bucket, nowMs, timeoutMs)
		const skipRead = epoch === undefined
		const read = skipRead
			? { value: undefined, timedOut: false as const }
			: yield* readBackend(bucket, key, nowMs, timeoutMs).pipe(Effect.mapError(toIOError(bucket, key)))
		const readEndedAt = yield* Clock.currentTimeMillis
		if (epoch !== undefined) recordReadOutcome(bucket, epoch, read.timedOut, readEndedAt)
		const value = read.value === undefined ? Option.none<A>() : Option.some(read.value as A)
		const status: EdgeCacheReadStatus = skipRead
			? "skipped"
			: read.timedOut
				? "timeout"
				: Option.isSome(value)
					? "hit"
					: "miss"
		const currentTimeMs = yield* Clock.currentTimeMillis
		const readMs = Num.subtract(currentTimeMs, readStartedAt)
		yield* Effect.annotateCurrentSpan({
			"cache.hit": Option.isSome(value),
			"cache.read_ms": readMs,
			"cache.read_status": status,
			"cache.read_timed_out": read.timedOut,
		})
		return { status, value, readMs } satisfies EdgeCacheReadResult<A>
	})

	const rawGet = Effect.fn("EdgeCache.rawGet")(function* <A>(bucket: string, key: string) {
		return (yield* rawGetDetailed<A>(bucket, key)).value
	})

	const rawPut = Effect.fn("EdgeCache.rawPut")(function* (
		bucket: string,
		givenKey: string,
		value: unknown,
		ttlSeconds: number,
	) {
		const key = yield* partitioned(givenKey)
		const nowMs = yield* Clock.currentTimeMillis
		return yield* trackOutboundSlot(
			backend.put(bucket, key, value, ttlSeconds, nowMs).pipe(Effect.mapError(toIOError(bucket, key))),
			slots,
		)
	})

	const rawDelete = Effect.fn("EdgeCache.rawDelete")(function* (bucket: string, givenKey: string) {
		const key = yield* partitioned(givenKey)
		return yield* backend.delete(bucket, key).pipe(Effect.mapError(toIOError(bucket, key)))
	})

	return {
		getOrCompute,
		invalidate,
		rawGetDetailed,
		rawGet,
		rawPut,
		rawDelete,
	} satisfies EdgeCacheServiceApi
}

/**
 * `cache` with every call {@link unpartitioned}: for entries that hold nothing a caller's data
 * scope narrows (org config, billing, flags), which every caller must read and evict alike.
 */
export const sharedAcrossPartitions = (cache: EdgeCacheServiceApi): EdgeCacheServiceApi => ({
	getOrCompute: (options, compute) => unpartitioned(cache.getOrCompute(options, compute)),
	invalidate: (options) => unpartitioned(cache.invalidate(options)),
	rawGetDetailed: (bucket, key, options) => unpartitioned(cache.rawGetDetailed(bucket, key, options)),
	rawGet: (bucket, key) => unpartitioned(cache.rawGet(bucket, key)),
	rawPut: (bucket, key, value, ttlSeconds) => unpartitioned(cache.rawPut(bucket, key, value, ttlSeconds)),
	rawDelete: (bucket, key) => unpartitioned(cache.rawDelete(bucket, key)),
})

export class EdgeCacheService extends Context.Service<EdgeCacheService, EdgeCacheServiceApi>()(
	"@maple/cache/EdgeCacheService",
) {
	/**
	 * Backed by the injected `CacheBackend` (the Workers Cache API in prod, in-memory in
	 * tests/dev — supplied by the host app). The runtime binding never enters
	 * this package, keeping `globalThis.caches` out of the web/cli bundles.
	 */
	static readonly layer = Layer.effect(
		this,
		Effect.gen(function* () {
			const backend = yield* CacheBackend
			const readTimeoutMs = yield* Config.Number("EDGE_CACHE_READ_TIMEOUT_MS").pipe(
				Config.withDefault(DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS),
			)
			return EdgeCacheService.of(makeEdgeCacheService(backend, readTimeoutMs))
		}),
	)
}
