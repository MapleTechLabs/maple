import {
	applyOverlay,
	decodeStatusPageHeartbeatJson,
	decodeStatusPageOverlayEntryJson,
	decodeStatusPageSnapshotJson,
	isStatusPageTombstone,
	pageFreshness,
	STATUS_PAGE_TOMBSTONE,
	STATUS_PAGE_OVERLAY_MAX_ENTRIES,
	type StatusPageFreshness,
	StatusPageKeys,
	StatusPageOverlay,
	type StatusPageOverlayEntry,
	type StatusPagePublisherHeartbeat,
	type StatusPageSnapshot,
} from "@maple/domain/status-page"
import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import type { StatusEnv, StatusStorageError } from "./ports"

/** A cached copy younger than this is served without asking KV. */
export const CACHE_FRESH_MS = 30_000

/** The assembled overlay is listed at most this often per colo, so an incident spike does not list per request. */
export const OVERLAY_CACHE_FRESH_MS = 10_000

/** KV `list` can lag a write by up to a minute; a cached entry younger than this survives a list that misses it. */
const LIST_LAG_MS = 120_000

export const cacheKey = (kind: "host" | "slug" | "snapshot" | "overlay", id: string): string =>
	`https://status-cache.invalid/${kind}/${encodeURIComponent(id)}`

/**
 * `gone`: the publisher left a tombstone, so the key was taken off the edge for certain.
 * `unavailable`: KV and the fallback both errored, so a miss cannot be told apart from an outage.
 */
export type Lookup<A> =
	| { readonly _tag: "found"; readonly value: A }
	| { readonly _tag: "missing" }
	| { readonly _tag: "gone" }
	| { readonly _tag: "unavailable" }

const found = <A>(value: A): Lookup<A> => ({ _tag: "found", value })
const MISSING = { _tag: "missing" } as const
const GONE = { _tag: "gone" } as const
const UNAVAILABLE = { _tag: "unavailable" } as const

interface Found<A> {
	readonly raw: string
	readonly value: A
}

const decodeFound = <A>(
	raw: string | null,
	decode: (raw: string) => Option.Option<A>,
): Option.Option<Found<A>> =>
	raw === null ? Option.none() : Option.map(decode(raw), (value) => ({ raw, value }))

/** Cached in place of a value when KV answered that the key does not exist. */
const KV_MISS = "missing"

/**
 * Cache (fresh) -> KV -> R2 -> cache (any age). An undecodable value is a miss, and a value read
 * from KV or R2 refreshes the cache. With `kvMissIsFinal`, a KV `null` ends the search, and with
 * `rememberMiss` that answer is cached for as long as a hit is. A tombstone in R2 ends the search
 * as `gone` and replaces the cached copy, so no older copy is served in its place.
 */
const readThrough = <A>(
	env: StatusEnv,
	input: {
		readonly cacheKey: string
		readonly kvKey: string
		readonly r2Key: string | null
		readonly kvMissIsFinal: boolean
		readonly rememberMiss: boolean
		readonly decode: (raw: string) => Option.Option<A>
	},
): Effect.Effect<Lookup<A>> =>
	Effect.gen(function* () {
		const { storage } = env
		const cached = yield* storage.cacheGet(input.cacheKey).pipe(Effect.orElseSucceed(() => null))
		const fromCache = decodeFound(cached?.value ?? null, input.decode)
		if (cached !== null && Num.subtract(env.nowMs, cached.storedAt) < CACHE_FRESH_MS) {
			if (Option.isSome(fromCache)) return found(fromCache.value.value)
			if (input.rememberMiss && cached.value === KV_MISS) return MISSING
		}
		const remember = (hit: Found<A>) =>
			storage
				.cachePut(input.cacheKey, { value: hit.raw, storedAt: env.nowMs })
				.pipe(Effect.ignore, Effect.as(found(hit.value)))

		const kv = yield* Effect.result(storage.kvGet(input.kvKey))
		const fromKv = Result.isSuccess(kv) ? decodeFound(kv.success, input.decode) : Option.none()
		if (Option.isSome(fromKv)) return yield* remember(fromKv.value)
		if (input.kvMissIsFinal && Result.isSuccess(kv) && kv.success === null) {
			// Never over a cached value: that copy is the fallback for when KV and R2 both fail.
			if (input.rememberMiss && Option.isNone(fromCache)) {
				yield* storage
					.cachePut(input.cacheKey, { value: KV_MISS, storedAt: env.nowMs })
					.pipe(Effect.ignore)
			}
			return MISSING
		}

		const r2 = input.r2Key === null ? null : yield* Effect.result(storage.r2Get(input.r2Key))
		const r2Raw = r2 !== null && Result.isSuccess(r2) ? r2.success : null
		if (r2Raw !== null && isStatusPageTombstone(r2Raw)) {
			// Kept in the cache too, so the old copy cannot come back if R2 fails as well later.
			yield* storage
				.cachePut(input.cacheKey, { value: STATUS_PAGE_TOMBSTONE, storedAt: env.nowMs })
				.pipe(Effect.ignore)
			return GONE
		}
		const fromR2 = decodeFound(r2Raw, input.decode)
		if (Option.isSome(fromR2)) return yield* remember(fromR2.value)
		if (Option.isSome(fromCache)) return found(fromCache.value.value)
		if (cached !== null && isStatusPageTombstone(cached.value)) return GONE
		const r2Failed = r2 === null || Result.isFailure(r2)
		return Result.isFailure(kv) && r2Failed ? UNAVAILABLE : MISSING
	})

const decodePageId = (raw: string): Option.Option<string> => {
	const id = Str.trim(raw)
	return /^[0-9a-f-]{36}$/u.test(id) ? Option.some(id) : Option.none()
}

/**
 * The page a hostname serves: KV `host:`, R2 `hosts/` when KV fails, then any cached answer.
 * A miss is remembered: the shared host has no page, and every `/s/<address>` request asks it first.
 */
export const pageIdForHost = (env: StatusEnv, hostname: string): Effect.Effect<Lookup<string>> =>
	readThrough(env, {
		cacheKey: cacheKey("host", Str.toLowerCase(hostname)),
		kvKey: StatusPageKeys.host(hostname),
		r2Key: StatusPageKeys.hostObject(hostname),
		kvMissIsFinal: true,
		rememberMiss: true,
		decode: decodePageId,
	})

/** The page at `/s/<address>`: KV `slug:`, R2 `slugs/` when KV fails, then any cached answer. */
export const pageIdForSlug = (env: StatusEnv, address: string): Effect.Effect<Lookup<string>> =>
	readThrough(env, {
		cacheKey: cacheKey("slug", address),
		kvKey: StatusPageKeys.slug(address),
		r2Key: StatusPageKeys.slugObject(address),
		kvMissIsFinal: true,
		rememberMiss: false,
		decode: decodePageId,
	})

/** The page's last published snapshot, from wherever is still answering; `gone` once it was taken down. */
export const loadSnapshot = (env: StatusEnv, pageId: string): Effect.Effect<Lookup<StatusPageSnapshot>> =>
	readThrough(env, {
		cacheKey: cacheKey("snapshot", pageId),
		kvKey: StatusPageKeys.snapshot(pageId),
		r2Key: StatusPageKeys.snapshotObject(pageId),
		kvMissIsFinal: false,
		rememberMiss: false,
		decode: decodeStatusPageSnapshotJson,
	})

const decodeOverlayJson = Schema.decodeUnknownOption(Schema.fromJsonString(StatusPageOverlay))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

export interface ListedOverlay {
	/** Every listed key, decodable or not: the entry cap counts these. */
	readonly keys: ReadonlyArray<string>
	readonly entries: ReadonlyArray<StatusPageOverlayEntry>
}

/** Lists the page's entry keys and reads each; a key gone or corrupt since the list is skipped. */
export const listOverlay = (
	env: StatusEnv,
	pageId: string,
): Effect.Effect<ListedOverlay, StatusStorageError> =>
	env.storage
		.kvList(StatusPageKeys.overlayPage(pageId), STATUS_PAGE_OVERLAY_MAX_ENTRIES)
		.pipe(
			Effect.flatMap((keys) =>
				Effect.forEach(
					keys,
					(key) =>
						env.storage
							.kvGet(key)
							.pipe(
								Effect.map((raw) =>
									raw === null ? [] : Option.toArray(decodeStatusPageOverlayEntryJson(raw)),
								),
							),
					{ concurrency: 10 },
				).pipe(Effect.map((lists) => ({ keys, entries: lists.flat() }))),
			),
		)

const readCachedOverlay = (env: StatusEnv, pageId: string) =>
	env.storage.cacheGet(cacheKey("overlay", pageId)).pipe(
		Effect.map((cached) =>
			cached === null
				? Option.none()
				: Option.map(decodeOverlayJson(cached.value), (overlay) => ({
						overlay,
						storedAt: cached.storedAt,
					})),
		),
		Effect.orElseSucceed(() => Option.none()),
	)

/** Entries in the colo's cached overlay, for merging with a list that may lag behind them. */
const cachedOverlayEntries = (
	env: StatusEnv,
	pageId: string,
): Effect.Effect<ReadonlyArray<StatusPageOverlayEntry>> =>
	readCachedOverlay(env, pageId).pipe(
		Effect.map((cached) =>
			Option.match(cached, { onNone: () => [], onSome: (hit) => hit.overlay.entries }),
		),
	)

/**
 * Caches the assembled overlay, keeping cached entries a lagging list has not caught up with yet.
 * The cache is read right before the write, so a post that raced the list is not dropped.
 */
export const rememberOverlay = (
	env: StatusEnv,
	pageId: string,
	entries: ReadonlyArray<StatusPageOverlayEntry>,
): Effect.Effect<StatusPageOverlay> =>
	cachedOverlayEntries(env, pageId).pipe(
		Effect.flatMap((previous) => {
			const listed = new Set(Arr.map(entries, (entry) => entry.id))
			const recent = Arr.filter(
				previous,
				(entry) => !listed.has(entry.id) && Num.subtract(env.nowMs, entry.at) < LIST_LAG_MS,
			)
			const overlay: StatusPageOverlay = { entries: [...entries, ...recent] }
			return env.storage
				.cachePut(cacheKey("overlay", pageId), {
					value: encodeJson(overlay),
					storedAt: env.nowMs,
				})
				.pipe(Effect.ignore, Effect.as(overlay))
		}),
	)

/** Break-glass entries, listed at most every 10s per colo; a failed list serves the cached copy, else none. */
export const loadOverlay = (env: StatusEnv, pageId: string): Effect.Effect<StatusPageOverlay> =>
	Effect.gen(function* () {
		const cached = yield* readCachedOverlay(env, pageId)
		if (
			Option.isSome(cached) &&
			Num.subtract(env.nowMs, cached.value.storedAt) < OVERLAY_CACHE_FRESH_MS
		) {
			return cached.value.overlay
		}
		const previous = Option.match(cached, { onNone: () => [], onSome: (hit) => hit.overlay.entries })
		return yield* listOverlay(env, pageId).pipe(
			Effect.flatMap((listed) => rememberOverlay(env, pageId, listed.entries)),
			Effect.orElseSucceed(() => ({ entries: previous })),
		)
	})

/** The publisher's last sweep; null when unreadable, which makes the page say it is delayed. */
export const loadHeartbeat = (env: StatusEnv): Effect.Effect<StatusPagePublisherHeartbeat | null> =>
	env.storage.kvGet(StatusPageKeys.heartbeat).pipe(
		Effect.map((raw) => (raw === null ? null : Option.getOrNull(decodeStatusPageHeartbeatJson(raw)))),
		Effect.orElseSucceed(() => null),
	)

export interface PageView {
	readonly snapshot: StatusPageSnapshot
	readonly freshness: StatusPageFreshness
}

/** The snapshot as visitors see it: break-glass updates applied, freshness judged. */
export const loadView = (env: StatusEnv, pageId: string): Effect.Effect<Lookup<PageView>> =>
	Effect.gen(function* () {
		const [snapshot, overlay, heartbeat] = yield* Effect.all(
			[loadSnapshot(env, pageId), loadOverlay(env, pageId), loadHeartbeat(env)],
			{ concurrency: "unbounded" },
		)
		if (snapshot._tag !== "found") return snapshot
		const merged = applyOverlay(snapshot.value, overlay)
		return found({
			snapshot: merged,
			freshness: pageFreshness({ snapshot: merged, heartbeat, nowMs: env.nowMs }),
		})
	})
