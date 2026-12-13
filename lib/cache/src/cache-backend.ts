// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { floor } from "@maple/math"
import { Number as Num, Context, Effect, Layer, Schema } from "effect"

/** A storage failure reported by an `EdgeCacheBackend` operation. */
export class EdgeCacheBackendError extends Schema.TaggedError<EdgeCacheBackendError>()(
	"@maple/cache/EdgeCacheBackendError",
	{
		op: Schema.Literals(["get", "put", "delete"]),
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/**
 * Internal storage interface for the edge cache. The concrete implementation is
 * injected as a `CacheBackend` layer. The bundle-sensitive Cloudflare Workers
 * backend (which closes over `globalThis.caches`) lives in the host app; the
 * pure in-memory backend below ships here so tests/dev and non-Workers hosts
 * have a default without pulling a runtime binding into the package.
 */
export interface EdgeCacheBackend {
	/**
	 * Which storage is actually behind this backend, surfaced on every
	 * `EdgeCacheService.getOrCompute` span as `cache.backend`. Without it there is
	 * no signal distinguishing the shared Workers cache from the per-isolate
	 * `memory` fallback — which is silently selected whenever `caches` is
	 * undefined, and makes every cross-request hit disappear.
	 */
	readonly name: "workers-cache" | "memory"
	readonly get: (
		bucket: string,
		hash: string,
		nowMs: number,
	) => Effect.Effect<unknown, EdgeCacheBackendError>
	readonly put: (
		bucket: string,
		hash: string,
		value: unknown,
		ttlSeconds: number,
		nowMs: number,
	) => Effect.Effect<void, EdgeCacheBackendError>
	readonly delete: (bucket: string, hash: string) => Effect.Effect<void, EdgeCacheBackendError>
}

/**
 * Injected edge-cache storage backend (`caches.default` in prod, in-memory in
 * tests/dev).
 */
export class CacheBackend extends Context.Service<CacheBackend, EdgeCacheBackend>()(
	"@maple/cache/CacheBackend",
) {}

interface MemoryEntry {
	readonly value: unknown
	readonly expiresAt: number
}

/** The in-memory backend, plus how many entries it currently holds. */
export interface MemoryCacheBackend extends EdgeCacheBackend {
	readonly size: () => number
}

const MEMORY_SWEEP_MIN_ENTRIES = 256
const DEFAULT_MEMORY_MAX_ENTRIES = 5_000

export interface MemoryBackendOptions {
	/** Hard upper bound on entries retained in memory; oldest (LRU) entries are evicted past it. */
	readonly maxEntries?: number
}

/** A pure in-process `EdgeCacheBackend`, used for tests, dev, and non-Workers hosts. */
export const makeMemoryBackend = (options?: MemoryBackendOptions): MemoryCacheBackend => {
	const maxEntries =
		options?.maxEntries !== undefined && Number.isFinite(options.maxEntries)
			? Num.ReducerMax.combine(0, floor(options.maxEntries))
			: DEFAULT_MEMORY_MAX_ENTRIES
	const store = new Map<string, MemoryEntry>()
	const composite = (bucket: string, hash: string) => `${bucket}:${hash}`
	let sweepAt = MEMORY_SWEEP_MIN_ENTRIES
	let earliestExpiryMs = Number.POSITIVE_INFINITY

	// Keys with a rotating part (`orgId:hour`) are never read again, so reads alone
	// would never evict them. Sweeping only once the map has doubled keeps `put` amortized O(1).
	const sweepExpired = (nowMs: number, force = false) => {
		if (!force && store.size < sweepAt) return
		let nextEarliest = Number.POSITIVE_INFINITY
		store.forEach((entry, key) => {
			if (entry.expiresAt <= nowMs) {
				store.delete(key)
			} else if (entry.expiresAt < nextEarliest) {
				nextEarliest = entry.expiresAt
			}
		})
		earliestExpiryMs = nextEarliest
		sweepAt = Num.ReducerMax.combine(MEMORY_SWEEP_MIN_ENTRIES, Num.multiply(store.size, 2))
	}

	const evictOverflow = (nowMs: number) => {
		if (store.size <= maxEntries) return
		// Prefer dropping expired entries before evicting live ones, but skip the
		// O(n) scan when no entry can have expired yet.
		if (earliestExpiryMs <= nowMs) {
			sweepExpired(nowMs, true)
			if (store.size <= maxEntries) return
		}
		for (const oldestKey of store.keys()) {
			if (store.size <= maxEntries) break
			store.delete(oldestKey)
		}
		if (store.size === 0) earliestExpiryMs = Number.POSITIVE_INFINITY
	}

	return {
		name: "memory",
		size: () => store.size,
		get: (bucket, hash, nowMs) =>
			Effect.sync(() => {
				const key = composite(bucket, hash)
				const entry = store.get(key)
				if (!entry) return undefined
				if (entry.expiresAt <= nowMs) {
					store.delete(key)
					return undefined
				}
				// Refresh insertion order for LRU eviction.
				store.delete(key)
				store.set(key, entry)
				return entry.value
			}),
		put: (bucket, hash, value, ttlSeconds, nowMs) =>
			Effect.sync(() => {
				const key = composite(bucket, hash)
				if (maxEntries === 0) {
					store.delete(key)
					return
				}
				const expiresAt = Num.sum(nowMs, Num.multiply(ttlSeconds, 1000))
				// A non-finite expiry would never compare as expired, so it is not stored.
				if (!Number.isFinite(expiresAt)) {
					store.delete(key)
					return
				}
				// Re-insert so updating an existing key refreshes its LRU recency.
				store.delete(key)
				store.set(key, { value, expiresAt })
				if (expiresAt < earliestExpiryMs) earliestExpiryMs = expiresAt
				sweepExpired(nowMs)
				evictOverflow(nowMs)
			}),
		delete: (bucket, hash) =>
			Effect.sync(() => {
				store.delete(composite(bucket, hash))
				if (store.size === 0) earliestExpiryMs = Number.POSITIVE_INFINITY
			}),
	}
}

/** `CacheBackend` layer backed by a fresh in-memory store. */
export const MemoryCacheBackendLive = Layer.sync(CacheBackend, () => CacheBackend.of(makeMemoryBackend()))
