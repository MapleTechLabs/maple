import { firstEventMs, shiftRangeMeta } from "../recording/replay-meta"
import type { PreparedRange } from "../recording/replay-prepare"
import { Number as Num, Option, Array as Arr, Record as Rec } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import {
	chunkAtOffset,
	chunkStartMs,
	checkpointAtOrBefore,
	INITIAL_WINDOW_BYTES,
	initialRanges,
	manifestStartMs,
	MAX_BYTES_PER_RANGE,
	MAX_CHUNKS_PER_RANGE,
	planRanges,
	rangeKey,
	rangesCovering,
	type ReplayRange,
} from "../recording/replay-range"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { Loader, LoadedRange, Manifest, Model } from "./model"

// The chunk loader as pure functions of the Model: plan once per session, load ranges one at a
// time, commit each into `loaded`, and cut the seed when the opening queue drains.

export const emptyLoader = (): Loader => ({
	isPlanned: false,
	loaded: [],
	seedCount: 0,
	seed: [],
	queue: [],
	seek: null,
	playheadMs: 0,
	range: { key: null, data: AsyncData.Idle() },
	rangeCache: {},
	seedVersion: 0,
	originMs: null,
	rangeMetas: [],
	fetchedRanges: [],
	failedRanges: [],
	backgroundFailure: null,
	isStarved: false,
})

export const manifestOf = (model: Model): Manifest | undefined =>
	Option.getOrUndefined(AsyncData.getData(model.manifest.data))

export const chunksOf = (model: Model) => manifestOf(model)?.chunks ?? []

export const planOf = (model: Model): ReadonlyArray<ReplayRange> => {
	const manifest = manifestOf(model)
	if (manifest === undefined) return []
	return planRanges(
		manifest.chunks,
		Num.ReducerMin.combine(manifest.maxBytesPerRequest, MAX_BYTES_PER_RANGE),
		Num.ReducerMin.combine(manifest.maxChunksPerRequest, MAX_CHUNKS_PER_RANGE),
	)
}

/** The active range, else the last loaded, else the plan's first, else 0–0. */
export const subscribedRange = (model: Model): ReplayRange =>
	model.loader.queue[0] ??
	model.loader.loaded.at(-1)?.range ??
	planOf(model)[0] ?? { fromChunkSeq: 0, toChunkSeq: 0 }

export const loadedThroughSeq = (loader: Loader): number =>
	Arr.reduce(loader.loaded, -1, (max, entry) => Num.ReducerMax.combine(max, entry.lastChunkSeq))

export const seedEvents = (loader: Pick<Loader, "seed">): ReadonlyArray<unknown> => loader.seed

/** How far into the recording the seed starts: 0 for the opening seed, more after a seek rebuild. */
export const seedShiftMs = (loader: Pick<Loader, "originMs" | "seed">): number =>
	loader.originMs === null || loader.seed.length === 0
		? 0
		: Num.ReducerMax.combine(0, Num.subtract(firstEventMs(loader.seed), loader.originMs))

/**
 * Event bytes the player holds at once. The rest of the recording downloads in the background for its
 * markers and idle gaps only. Covers ~99.7% of sessions whole; longer ones play in windows of this
 * size, rebuilt from a checkpoint as the playhead reaches each window's end.
 */
export const MAX_PLAYABLE_BYTES = 50_000_000

const bytesIn = (model: Model, range: ReplayRange): number =>
	Arr.reduce(chunksOf(model), 0, (sum, chunk) =>
		chunk.chunk_seq >= range.fromChunkSeq && chunk.chunk_seq <= range.toChunkSeq
			? Num.sum(sum, chunk.byte_size)
			: sum,
	)

const loadedBytes = (model: Model): number =>
	Arr.reduce(model.loader.loaded, 0, (sum, entry) => Num.sum(sum, bytesIn(model, entry.range)))

/**
 * The planned range after the loaded span: by plan order, not `through + 1`, since the manifest can
 * skip a chunk right at a range boundary.
 */
const nextPlanned = (model: Model): ReplayRange | undefined => {
	const through = loadedThroughSeq(model.loader)
	return Option.getOrUndefined(Arr.findFirst(planOf(model), (range) => range.fromChunkSeq > through))
}

/** The checkpoint a full window slides to: the latest one before the first chunk it lacks, if past its start. */
const slideAnchor = (model: Model) => {
	const anchor = checkpointAtOrBefore(chunksOf(model), Num.increment(loadedThroughSeq(model.loader)))
	const windowStart = model.loader.loaded[0]?.range.fromChunkSeq ?? 0
	return anchor !== undefined && anchor.chunk_seq > windowStart ? anchor : undefined
}

/**
 * Whether `range` can join the playable window. Past the cap it can only when the window has nowhere
 * to slide (no checkpoint after its start): holding more beats a replay that freezes mid-session.
 */
const fitsWindow = (model: Model, range: ReplayRange): boolean =>
	Num.sum(loadedBytes(model), bytesIn(model, range)) <= MAX_PLAYABLE_BYTES ||
	slideAnchor(model) === undefined

/** Range answers kept for re-seeks; the oldest go first past this many. */
export const RANGE_CACHE_LIMIT = 12

export const cacheRange = (
	cache: Loader["rangeCache"],
	key: string,
	prepared: PreparedRange,
): Loader["rangeCache"] => {
	const kept = Arr.filter(Rec.toEntries(cache), ([cached]) => cached !== key)
	const entries: ReadonlyArray<readonly [string, PreparedRange]> = [...kept, [key, prepared]]
	return Rec.fromEntries(entries.slice(-RANGE_CACHE_LIMIT))
}

/** Ranges after the seed, for the feed Mounts. */
export const trailingRanges = (loader: Pick<Loader, "seedCount" | "loaded">): ReadonlyArray<LoadedRange> =>
	loader.seedCount === 0 ? [] : loader.loaded.slice(loader.seedCount)

export const loadedUntilMs = (model: Model): number => {
	const through = loadedThroughSeq(model.loader)
	const chunks = chunksOf(model)
	if (through < 0) return 0
	return Option.match(
		Arr.findLast(chunks, (chunk) => chunk.chunk_seq <= through),
		{
			onNone: () => 0,
			onSome: (last) =>
				Num.subtract(Num.sum(chunkStartMs(last), last.duration_ms), manifestStartMs(chunks)),
		},
	)
}

export const hasMoreChunks = (model: Model): boolean => {
	const lastSeq = chunksOf(model).at(-1)?.chunk_seq
	const through = loadedThroughSeq(model.loader)
	return lastSeq !== undefined && through >= 0 && through < lastSeq
}

/** Plans the opening window once the manifest lands, and only once per session. */
export const planOnce = (model: Model): Model => {
	const chunks = chunksOf(model)
	if (model.loader.isPlanned || chunks.length === 0) return model
	return {
		...model,
		loader: {
			...model.loader,
			isPlanned: true,
			loaded: [],
			seedCount: 0,
			seed: [],
			seek: null,
			queue: initialRanges(chunks, planOf(model)),
			originMs: null,
			rangeMetas: [],
			fetchedRanges: [],
			failedRanges: [],
			backgroundFailure: null,
			isStarved: false,
		},
	}
}

/**
 * Commits the active range from its prepared answer and advances the queue; cuts the seed when it
 * drains. An answer for another range than the active one is not committed.
 */
export const advance = (model: Model, prepared: Option.Option<PreparedRange>): Model => {
	const { loader } = model
	const active = loader.queue[0]
	if (active === undefined) return cutSeed(model)
	const key = rangeKey(active)
	if (Arr.some(loader.loaded, (entry) => entry.key === key))
		return advance({ ...model, loader: { ...loader, queue: loader.queue.slice(1) } }, prepared)
	if (Option.isNone(prepared) || rangeKey(prepared.value.meta) !== key) return model
	const through = loadedThroughSeq(loader)
	const { events, meta } = prepared.value
	const originMs = loader.originMs ?? (events.length > 0 ? firstEventMs(events) : null)
	const isKnown = Arr.some(loader.rangeMetas, (known) => known.fromChunkSeq === active.fromChunkSeq)
	const rangeMetas =
		originMs === null || isKnown || events.length === 0
			? loader.rangeMetas
			: [...loader.rangeMetas, shiftRangeMeta(meta, originMs)]
	const fetchedRanges = loader.fetchedRanges.includes(active.fromChunkSeq)
		? loader.fetchedRanges
		: [...loader.fetchedRanges, active.fromChunkSeq]
	// The opening window always plays; after it, a range joins the player only while it continues the
	// loaded span and fits the cap. Anything else was fetched for its markers alone.
	const isPlayable =
		loader.seedCount === 0 ||
		(active.fromChunkSeq === nextPlanned(model)?.fromChunkSeq && fitsWindow(model, active))
	const loaded: ReadonlyArray<LoadedRange> = isPlayable
		? [
				...loader.loaded,
				// Through the range's planned end, so a chunk missing from it never stalls the next range.
				{
					key,
					range: active,
					events,
					lastChunkSeq: Num.ReducerMax.combine(active.toChunkSeq, through),
				},
			]
		: loader.loaded
	return continueDownload(
		cutSeed({
			...model,
			loader: {
				...loader,
				loaded,
				queue: loader.queue.slice(1),
				originMs,
				rangeMetas,
				fetchedRanges,
				isStarved: isPlayable ? false : loader.isStarved,
			},
		}),
	)
}

/**
 * Keep downloading until the whole recording is fetched: the next playable range while it fits the
 * cap, then the rest for its markers and gaps.
 */
const continueDownload = (model: Model): Model => {
	const { loader } = model
	if (loader.seedCount === 0 || loader.queue.length > 0) return model
	const playable = nextPlanned(model)
	const isSkipped = (range: ReplayRange) =>
		loader.fetchedRanges.includes(range.fromChunkSeq) || loader.failedRanges.includes(range.fromChunkSeq)
	const next =
		playable !== undefined &&
		!loader.failedRanges.includes(playable.fromChunkSeq) &&
		fitsWindow(model, playable)
			? playable
			: // The first range never fetched, wherever it is: a seek can jump the download past some.
				Option.getOrUndefined(Arr.findFirst(planOf(model), (range) => !isSkipped(range)))
	return next === undefined ? model : { ...model, loader: { ...loader, queue: [next] } }
}

const cutSeed = (model: Model): Model => {
	const { loader } = model
	if (loader.queue.length > 0 || loader.loaded.length === 0 || loader.seedCount > 0) return model
	return {
		...model,
		loader: {
			...loader,
			seedCount: loader.loaded.length,
			seed: Arr.flatMap(loader.loaded, (entry) => entry.events),
			seek: loader.seek === null ? null : { ...loader.seek, isLoading: false },
			seedVersion: Num.increment(loader.seedVersion),
		},
	}
}

/** Where the loaded span starts, in ms from the recording's start. */
export const loadedFromMs = (model: Model): number => {
	const from = model.loader.loaded[0]?.range.fromChunkSeq
	const chunks = chunksOf(model)
	return Option.match(
		Arr.findFirst(chunks, (chunk) => chunk.chunk_seq === from),
		{ onNone: () => 0, onSome: (first) => Num.subtract(chunkStartMs(first), manifestStartMs(chunks)) },
	)
}

/** Whether the recording is larger than the player may hold, so it plays in windows. */
const isWindowed = (model: Model): boolean =>
	Arr.reduce(chunksOf(model), 0, (sum, chunk) => Num.sum(sum, chunk.byte_size)) > MAX_PLAYABLE_BYTES

const rebuildAt = (model: Model, offsetMs: number, anchorSeq: number, resume: boolean): Model => ({
	...model,
	player: { ...model.player, playback: { _tag: "Buffering", resumeAfter: resume } },
	loader: {
		...model.loader,
		// A windowed recording's cached answers belong to the window being left; kept, they would sit
		// outside the cap. A smaller one keeps them: they cannot exceed the cap, and make re-seeks instant.
		rangeCache: isWindowed(model) ? {} : model.loader.rangeCache,
		playheadMs: offsetMs,
		loaded: [],
		seedCount: 0,
		seed: [],
		seek: { targetMs: offsetMs, isLoading: true },
		isStarved: false,
		queue: rangesCovering(chunksOf(model), planOf(model), anchorSeq, INITIAL_WINDOW_BYTES),
	},
})

/**
 * Track the playhead. Past the cap, the playhead reaching the end of the playable
 * window rebuilds the player from the latest checkpoint before it, and playback carries on.
 */
export const reportProgress = (model: Model, offsetMs: number, isStarved = false): Model => {
	const next = {
		...model,
		loader: { ...model.loader, playheadMs: offsetMs, isStarved: model.loader.isStarved || isStarved },
	}
	const { loader } = next
	// The engine running dry is the window's end whatever the manifest's estimate of it says.
	const isAtEnd = isStarved || Num.sum(offsetMs, 1_000) >= loadedUntilMs(next)
	if (loader.seedCount === 0 || !hasMoreChunks(next) || !isAtEnd) return next
	const playable = nextPlanned(next)
	if (playable === undefined || fitsWindow(next, playable)) return next
	const anchor = slideAnchor(next)
	if (anchor === undefined) return next
	return rebuildAt(next, offsetMs, anchor.chunk_seq, true)
}

/** A rebuilt loader when the target is outside the loaded span. */
export const requestSeek = (model: Model, offsetMs: number, resume: boolean): Option.Option<Model> => {
	const chunks = chunksOf(model)
	const loader = { ...model.loader, playheadMs: offsetMs }
	const target = chunkAtOffset(chunks, offsetMs)
	if (target === undefined) return Option.none()
	const isLoaded =
		target.chunk_seq <= loadedThroughSeq(loader) &&
		Arr.some(
			loader.loaded,
			(entry) =>
				target.chunk_seq >= entry.range.fromChunkSeq && target.chunk_seq <= entry.range.toChunkSeq,
		)
	if (isLoaded) return Option.none()
	const anchor = checkpointAtOrBefore(chunks, target.chunk_seq)
	if (anchor === undefined) return Option.none()
	return Option.some(rebuildAt({ ...model, loader }, offsetMs, anchor.chunk_seq, resume))
}

/** A background range failed: skip it and carry on with the rest of the download. */
export const skipFailed = (model: Model, failure: LoadFailure): Model => {
	const active = model.loader.queue[0]
	if (active === undefined) return model
	const { loader } = model
	return continueDownload({
		...model,
		loader: {
			...loader,
			queue: loader.queue.slice(1),
			failedRanges: [...loader.failedRanges, active.fromChunkSeq],
			backgroundFailure: failure,
		},
	})
}

/** The background failure the playhead has reached: the next playable range failed and the window is used up. */
export const neededFailure = (model: Model): LoadFailure | null => {
	const { loader } = model
	// Checked first: this runs on every render, and the plan below is rebuilt from every chunk.
	if (loader.backgroundFailure === null || loader.seedCount === 0) return null
	const next = nextPlanned(model)
	return next !== undefined &&
		loader.failedRanges.includes(next.fromChunkSeq) &&
		(loader.isStarved || Num.sum(loader.playheadMs, 1_000) >= loadedUntilMs(model))
		? loader.backgroundFailure
		: null
}

/** Retry after a background failure: forget the failures and rebuild from a checkpoint at the playhead. */
export const retryAt = (model: Model, offsetMs: number): Model => {
	const chunks = chunksOf(model)
	const target = chunkAtOffset(chunks, offsetMs)
	const anchor = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(target), (target) =>
			checkpointAtOrBefore(chunks, target.chunk_seq),
		),
	)
	const cleared: Model = {
		...model,
		loader: { ...model.loader, failedRanges: [], backgroundFailure: null },
	}
	return anchor === undefined ? cleared : rebuildAt(cleared, offsetMs, anchor.chunk_seq, false)
}

/** The playhead reached the loaded end while more is coming. */
export const isBuffering = (model: Model): boolean =>
	model.loader.seek?.isLoading !== true &&
	model.loader.queue.length > 0 &&
	model.loader.seedCount > 0 &&
	Num.sum(model.loader.playheadMs, 1_000) >= loadedUntilMs(model) &&
	hasMoreChunks(model)
