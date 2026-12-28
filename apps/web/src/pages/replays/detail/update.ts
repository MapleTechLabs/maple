/** `/replays/$sessionId`'s update: the entry reads, the recording loader and the player, on the page's Model. */
import { nonZeroOr } from "@maple/ui/lib/number"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, Option, Result } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { PageContext } from "../../../page-context"
import { controlValue, type TransportAction } from "../recording/replay-engine-mount"
import { combineRangeMetas, deriveMeta } from "../recording/replay-meta"
import { rangeKey, replayRangeInput } from "../recording/replay-range"
import {
	FetchReplayDetail,
	FetchReplayManifest,
	FetchReplayRange,
	FetchReplayTraceSpans,
	FetchReplayTraceSummaries,
	FetchReplayTranscript,
	type ReplayDetailCommand,
	ResolveReplayClock,
	ToggleReplayFullscreen,
} from "./commands"
import { detailOf, manifestTotalMs, playerStatus, realOffsetOf, traceWindowOf, windowOf } from "./derive"
import {
	advance,
	cacheRange,
	emptyLoader,
	planOnce,
	reportProgress,
	requestSeek,
	retryAt,
	seedShiftMs,
	skipFailed,
	subscribedRange,
} from "./loader"
import { ReplayDetailMessage as Message } from "./messages"
import type { Model, Playback, Player } from "./model"

/** What an update step returns: the next Model and the Commands it asks for. */
export type Return = Readonly<{ model: Model; commands?: ReadonlyArray<ReplayDetailCommand> }>
type Context = Pick<PageContext, "orgId">
type Route = { readonly sessionId: string; readonly search: Model["search"] }

const PAUSED: Playback = { _tag: "Paused" }
const PLAYING: Playback = { _tag: "Playing" }
const FINISHED: Playback = { _tag: "Finished" }

const initialPlayer: Player = {
	playback: { _tag: "Buffering", resumeAfter: false },
	currentMs: 0,
	totalMs: 0,
	speed: 1,
	isSkippingIdle: true,
	isFullscreen: false,
	control: "",
	controlNonce: 0,
}

const sessionInput = (model: Model) => ({ sessionId: model.sessionId, ...windowOf(model) })

/** The route loader's reads: the session row, the manifest and the transcript. */
const requestEntry = (model: Model, context: Context, mode: Keyed.RequestMode): Return => {
	const data = sessionInput(model)
	const slots = [
		["detail", requestKey(context.orgId, "getReplay", { data })],
		["manifest", requestKey(context.orgId, "getReplayManifest", { data })],
		["transcript", requestKey(context.orgId, "getSessionTranscript", { data })],
	] as const
	const detail = Keyed.request(model.detail, slots[0][1], mode)
	const manifest = Keyed.request(model.manifest, slots[1][1], mode)
	const transcript = Keyed.request(model.transcript, slots[2][1], mode)
	return {
		model: {
			...model,
			detail: Option.getOrElse(detail, () => model.detail),
			manifest: Option.getOrElse(manifest, () => model.manifest),
			transcript: Option.getOrElse(transcript, () => model.transcript),
		},
		commands: [
			...(Option.isSome(detail)
				? [FetchReplayDetail.make({ key: slots[0][1], ...data, refresh: mode === "Refresh" })]
				: []),
			...(Option.isSome(manifest)
				? [FetchReplayManifest.make({ key: slots[1][1], ...data, refresh: mode === "Refresh" })]
				: []),
			...(Option.isSome(transcript)
				? [FetchReplayTranscript.make({ key: slots[2][1], ...data, refresh: mode === "Refresh" })]
				: []),
		],
	}
}

/** The studio's own reads once the session is known: the events subscription and the trace bars. */
const requestStudio = (model: Model, context: Context): Return => {
	const session = detailOf(model)
	if (session === undefined) return { model }
	const window = traceWindowOf(model, session)
	const summariesKey = requestKey(context.orgId, "getSessionTraceSummaries", {
		data: { traceIds: session.traceIds, ...window },
	})
	const summaries = Keyed.request(model.traceSummaries, summariesKey, "Load")
	// The first subscription is always 0–0, sent before the manifest is known;
	// that request goes out even when the plan already names another range.
	const opening = { fromChunkSeq: 0, toChunkSeq: 0 }
	const isFirstMount = model.loader.range.key === null
	const ranged = syncRange(model, context)
	const prefetch =
		isFirstMount && rangeKey(subscribedRange(model)) !== rangeKey(opening)
			? [
					FetchReplayRange.make({
						key: rangeRequestKey(model, context, opening),
						sessionId: model.sessionId,
						...opening,
						...windowOf(model),
					}),
				]
			: []
	return {
		model: { ...ranged.model, traceSummaries: Option.getOrElse(summaries, () => model.traceSummaries) },
		commands: [
			...prefetch,
			...(ranged.commands ?? []),
			...(Option.isSome(summaries)
				? [
						FetchReplayTraceSummaries.make({
							key: summariesKey,
							traceIds: session.traceIds,
							...window,
						}),
					]
				: []),
		],
	}
}

const rangeRequestKey = (
	model: Model,
	context: Context,
	range: { fromChunkSeq: number; toChunkSeq: number },
) =>
	requestKey(context.orgId, "getReplayEvents", {
		data: replayRangeInput(model.sessionId, windowOf(model), range),
	})

/** The single events subscription: answer from the cache or fetch, then commit what it can. */
const syncRange = (model: Model, context: Context, mode: Keyed.RequestMode = "Load"): Return => {
	const range = subscribedRange(model)
	const key = rangeRequestKey(model, context, range)
	const cached = model.loader.rangeCache[key]
	if (cached !== undefined && mode === "Load") {
		const answered: Model = {
			...model,
			loader: { ...model.loader, range: { key, data: AsyncData.Success({ data: cached }) } },
		}
		const advanced = withMeta(model, advance(answered, Option.some(cached)))
		const sought = applyPendingSeek(advanced, context)
		if (sought.commands !== undefined) return sought
		return rangeKey(subscribedRange(sought.model)) === rangeKey(range)
			? sought
			: syncRange(sought.model, context)
	}
	// A failed range is not asked again on every engine tick; the player's retry button refreshes it.
	const failed = model.loader.range.key === key && AsyncData.isFailure(model.loader.range.data)
	if (failed && mode === "Load") return { model }
	return Option.match(Keyed.request(model.loader.range, key, mode), {
		onNone: () => ({ model }),
		onSome: (slot) => ({
			model: { ...model, loader: { ...model.loader, range: slot } },
			commands: [
				FetchReplayRange.make({ key, sessionId: model.sessionId, ...range, ...windowOf(model) }),
			],
		}),
	})
}

/**
 * The opening range answered before the manifest named any chunk: its events are kept for the plan, and
 * an answer from before the first upload is asked for again.
 */
const reopenRange = (model: Model): Model => {
	const { key, data } = model.loader.range
	const settled = AsyncData.isSuccess(data) ? Option.some(data.data) : Option.none()
	if (key === null || Option.isNone(settled)) return model
	return {
		...model,
		loader:
			settled.value.events.length > 0
				? { ...model.loader, rangeCache: cacheRange(model.loader.rangeCache, key, settled.value) }
				: { ...model.loader, range: { key, data: AsyncData.Idle() } },
	}
}

/** After a commit: the recording's markers, gaps and event-clock duration from every loaded range. */
const withMeta = (before: Model, after: Model): Model => {
	const { originMs, rangeMetas } = after.loader
	if (rangeMetas === before.loader.rangeMetas || originMs === null) return after
	const meta = combineRangeMetas(originMs, rangeMetas)
	// Batched error-triggered uploads share receipt timestamps, so manifest duration can underreport
	// actual captured footage; expand totalMs when loaded events reach further on the recording clock.
	const loadedEndMs = Arr.reduce(rangeMetas, 0, (max, range) =>
		range.lastMs === null ? max : Num.ReducerMax.combine(max, range.lastMs),
	)
	const totalMs = Num.ReducerMax.combine(after.player.totalMs, loadedEndMs)
	return {
		...after,
		meta,
		player: totalMs === after.player.totalMs ? after.player : { ...after.player, totalMs },
	}
}

const instruct = (
	model: Model,
	action: TransportAction,
	offsetMs?: number,
	patch: Partial<Player> = {},
): Model => {
	const controlNonce = Num.increment(model.player.controlNonce)
	return {
		...model,
		player: {
			...model.player,
			...patch,
			controlNonce,
			control: controlValue(controlNonce, action, offsetMs),
		},
	}
}

const isReady = (model: Model): boolean => {
	const session = detailOf(model)
	return session !== undefined && playerStatus(model, session).status === "ready"
}

const togglePlay = (model: Model, context: Context): Return => {
	if (!isReady(model)) return { model }
	switch (model.player.playback._tag) {
		case "Finished":
			// A later checkpoint may have evicted the beginning of the recording.
			return seekTo(model, context, 0, true)
		case "Playing":
			return { model: instruct(model, "pause", undefined, { playback: PAUSED }) }
		case "Paused":
			return { model: instruct(model, "resume", undefined, { playback: PLAYING }) }
		case "Scrubbing":
		case "Buffering":
			return { model }
	}
}

/** Rebuild outside the loaded span, else drive the engine. */
const seekTo = (model: Model, context: Context, offsetMs: number, replay = false): Return => {
	const { player } = model
	if (!isReady(model) || player.playback._tag === "Scrubbing" || player.playback._tag === "Buffering")
		return { model }
	const currentMs = Num.ReducerMax.combine(0, Num.ReducerMin.combine(offsetMs, player.totalMs))
	const atEnd = currentMs === player.totalMs
	const play = !atEnd && (replay || player.playback._tag === "Playing")
	const placed: Model = {
		...model,
		pendingSeekAt: null,
		loader: { ...model.loader, playheadMs: currentMs, isStarved: false },
		player: { ...player, currentMs, playback: atEnd ? FINISHED : play ? PLAYING : PAUSED },
	}
	return Option.match(requestSeek(placed, currentMs, play), {
		onSome: (rebuilt) => syncRange(rebuilt, context),
		onNone: () => ({
			model: replay ? instruct(placed, "replay") : instruct(placed, play ? "play" : "pause", currentMs),
		}),
	})
}

/**
 * Consumes a pending URL `at` seek once the recording's origin and duration are known.
 * Before the engine mounts (`Buffering`), positions the seed directly or rebuilds to the target
 * checkpoint so the player never flashes `0:00` or mounts an unneeded opening engine.
 * Once the engine is ready, seeks it in place (or rebuilds if outside the loaded span).
 */
const applyPendingSeek = (
	model: Model,
	context: Context,
	options: { readonly allowZeroDuration?: boolean; readonly syncAfter?: boolean } = {},
): Return => {
	const at = model.pendingSeekAt
	const finish = (next: Model): Return =>
		options.syncAfter === true ? syncRange(next, context) : { model: next }
	if (
		at === null ||
		model.loader.originMs === null ||
		model.loader.seedCount === 0 ||
		model.loader.seek?.isLoading === true
	)
		return finish(model)
	if (model.player.totalMs <= 0 && options.allowZeroDuration !== true) return finish(model)
	const cleared: Model = { ...model, pendingSeekAt: null }
	const offset = realOffsetOf(cleared, at)
	if (offset === undefined) return finish(cleared)
	if (cleared.player.playback._tag === "Buffering") {
		const resume = cleared.player.playback.resumeAfter
		return Option.match(requestSeek(cleared, offset, resume), {
			onSome: (rebuilt) => syncRange(rebuilt, context),
			onNone: () =>
				finish({
					...cleared,
					loader: {
						...cleared.loader,
						playheadMs: offset,
						seek: { targetMs: offset, isLoading: false },
						isStarved: false,
					},
					player: { ...cleared.player, currentMs: offset },
				}),
		})
	}
	if (cleared.player.totalMs <= 0) return finish(cleared)
	return seekTo(cleared, context, offset)
}

const positionAt = (model: Model, ratio: number) =>
	Num.round(
		Num.multiply(Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, ratio)), model.player.totalMs),
		0,
	)

/** Only the preview moves during a drag. A seek can fetch chunks and rebuild the entire DOM. */
const startScrub = (model: Model, ratio: number): Model => {
	const previous = model.player.playback
	if (
		previous._tag === "Buffering" ||
		previous._tag === "Scrubbing" ||
		model.player.totalMs <= 0 ||
		!isReady(model)
	)
		return model
	const playback: Playback = { _tag: "Scrubbing", previous, previewMs: positionAt(model, ratio) }
	const cleared: Model = { ...model, pendingSeekAt: null }
	return previous._tag === "Playing"
		? instruct(cleared, "pause", undefined, { playback })
		: { ...cleared, player: { ...cleared.player, playback } }
}

const endScrub = (model: Model, context: Context, ratio?: number): Return => {
	const { playback } = model.player
	if (playback._tag !== "Scrubbing") return { model }
	const restored = { ...model, player: { ...model.player, playback: playback.previous } }
	if (ratio !== undefined) return seekTo(restored, context, positionAt(model, ratio))
	return { model: playback.previous._tag === "Playing" ? instruct(restored, "resume") : restored }
}

export const init = (route: Route, context: Context): Return => {
	const model: Model = {
		sessionId: route.sessionId,
		search: route.search,
		pendingSeekAt: route.search.at ?? null,
		nowMs: 0,
		detail: Keyed.idle(),
		manifest: Keyed.idle(),
		transcript: Keyed.idle(),
		traceSummaries: Keyed.idle(),
		loader: emptyLoader(),
		meta: deriveMeta([]),
		player: initialPlayer,
		railTab: "events",
		eventFilter: "all",
		isEventLegendOpen: false,
		openEventIndex: null,
		expandedTraces: [],
		spans: {},
	}
	const entry = requestEntry(model, context, "Load")
	return { model: entry.model, commands: [ResolveReplayClock.make({}), ...(entry.commands ?? [])] }
}

/** A new URL: `t` changes the partition window (and every key); `at` seeks the player. */
export const routeChanged = (model: Model, search: Model["search"], context: Context): Return => {
	const tChanged = search.t !== model.search.t
	const atChanged = search.at !== model.search.at
	if (!tChanged && !atChanged) return { model }
	const next: Model = {
		...model,
		search,
		pendingSeekAt: atChanged ? (search.at ?? null) : model.pendingSeekAt,
	}
	if (tChanged) return requestEntry(next, context, "Load")
	return applyPendingSeek(next, context)
}

const accept = (context: Context, next: Model): Return =>
	detailOf(next) === undefined ? { model: next } : requestStudio(next, context)

/** While the user or a new seed owns the clock, the old engine can still have events in flight. */
const acceptsClock = (model: Model, seedVersion: number) =>
	seedVersion === model.loader.seedVersion &&
	model.player.playback._tag !== "Scrubbing" &&
	model.player.playback._tag !== "Buffering"

export const update = (model: Model, message: Message, context: Context): Return =>
	Message.match(message, {
		ReadRoute: ({ search }) => routeChanged(model, search, context),
		CompletedResolveClock: ({ nowMs }) => ({ model: { ...model, nowMs } }),
		TickedLivePoll: () => {
			const entry = requestEntry(model, context, "Refresh")
			return { model: entry.model, commands: [ResolveReplayClock.make({}), ...(entry.commands ?? [])] }
		},
		CompletedFetchDetail: ({ key, result }) =>
			accept(context, { ...model, detail: Keyed.accept(model.detail, key, result) }),
		CompletedFetchManifest: ({ key, result }) => {
			const manifest = Keyed.accept(model.manifest, key, result)
			if (manifest === model.manifest) return { model }
			const planned = planOnce({ ...model, manifest })
			const next = planned.loader.isPlanned && !model.loader.isPlanned ? reopenRange(planned) : planned
			const withTotal = {
				...next,
				player: { ...next.player, totalMs: nonZeroOr(manifestTotalMs(next), next.player.totalMs) },
			}
			return accept(context, withTotal)
		},
		CompletedFetchTranscript: ({ key, result }) => ({
			model: { ...model, transcript: Keyed.accept(model.transcript, key, result) },
		}),
		CompletedFetchTraceSummaries: ({ key, result }) => ({
			model: { ...model, traceSummaries: Keyed.accept(model.traceSummaries, key, result) },
		}),
		CompletedFetchRange: ({ key, result }) => {
			if (key !== model.loader.range.key) return { model }
			const range = Keyed.accept(model.loader.range, key, result)
			const cached = Result.match(result, {
				onSuccess: (rows) => cacheRange(model.loader.rangeCache, key, rows),
				onFailure: () => model.loader.rangeCache,
			})
			const stored: Model = { ...model, loader: { ...model.loader, range, rangeCache: cached } }
			if (Result.isFailure(result))
				// The opening window (or a seek's) failing is the player's error; a background range failing
				// is skipped, and only surfaces if the playhead gets to it.
				return stored.loader.seedCount === 0
					? { model: stored }
					: syncRange(skipFailed(stored, result.failure), context)
			const advanced = advance(stored, Option.some(result.success))
			// A range fetched only for its markers is not kept: past the cap, holding its events is the
			// memory the cap exists to bound.
			const isHeld = Arr.some(
				advanced.loader.loaded,
				(entry) => rangeRequestKey(advanced, context, entry.range) === key,
			)
			const kept = isHeld
				? advanced
				: { ...advanced, loader: { ...advanced.loader, rangeCache: model.loader.rangeCache } }
			return applyPendingSeek(withMeta(model, kept), context, { syncAfter: true })
		},
		CompletedFetchSpans: ({ traceId, result }) => ({
			model: {
				...model,
				spans: { ...model.spans, [traceId]: AsyncData.settle(AsyncData.Loading(), result) },
			},
		}),
		ReadiedEngine: ({ seedVersion, totalMs }) => {
			// The seed version moves only once a rebuild's window is cut: until then it is the old engine.
			if (
				seedVersion !== model.loader.seedVersion ||
				model.loader.seek?.isLoading === true ||
				model.player.playback._tag === "Scrubbing"
			)
				return { model }
			const startMs = model.loader.seek?.targetMs ?? 0
			const { playback } = model.player
			const duration = Num.ReducerMax.combine(
				nonZeroOr(manifestTotalMs(model), totalMs),
				Num.ReducerMax.combine(model.player.totalMs, Num.sum(seedShiftMs(model.loader), totalMs)),
			)
			const ready: Model = {
				...model,
				player: {
					...model.player,
					// rrweb only knows the loaded seed; the manifest knows the whole recording.
					totalMs: duration,
					currentMs: startMs,
					playback: duration > 0 && startMs >= duration ? FINISHED : PAUSED,
				},
			}
			if (ready.pendingSeekAt !== null) {
				return applyPendingSeek(ready, context, { allowZeroDuration: true })
			}
			// A seek or window slide that interrupted playback carries on in the new engine.
			return {
				model:
					playback._tag === "Buffering" && playback.resumeAfter
						? instruct(ready, "play", startMs, { playback: PLAYING })
						: ready,
			}
		},
		TickedEngine: ({ seedVersion, currentMs }) =>
			!acceptsClock(model, seedVersion)
				? { model }
				: syncRange(
						reportProgress({ ...model, player: { ...model.player, currentMs } }, currentMs),
						context,
					),
		StarvedEngine: ({ seedVersion, currentMs }) =>
			!acceptsClock(model, seedVersion)
				? { model }
				: syncRange(
						reportProgress({ ...model, player: { ...model.player, currentMs } }, currentMs, true),
						context,
					),
		FinishedEngine: ({ seedVersion }) =>
			!acceptsClock(model, seedVersion)
				? { model }
				: {
						model: {
							...model,
							player: { ...model.player, currentMs: model.player.totalMs, playback: FINISHED },
						},
					},
		ClickedPlay: () => togglePlay(model, context),
		StartedScrub: ({ ratio }) => ({ model: startScrub(model, ratio) }),
		MovedScrub: ({ ratio }) => {
			const { playback } = model.player
			if (playback._tag !== "Scrubbing") return { model }
			return {
				model: {
					...model,
					player: {
						...model.player,
						playback: { ...playback, previewMs: positionAt(model, ratio) },
					},
				},
			}
		},
		CommittedScrub: ({ ratio }) => endScrub(model, context, ratio),
		CancelledScrub: () => endScrub(model, context),
		RequestedSeekRatio: ({ ratio }) => seekTo(model, context, positionAt(model, ratio)),
		RequestedSeek: ({ offsetMs }) => seekTo(model, context, offsetMs),
		RequestedSeekBy: ({ deltaMs }) => seekTo(model, context, Num.sum(model.player.currentMs, deltaMs)),
		RequestedSeekToTimestamp: ({ timestamp }) => {
			const offset = realOffsetOf(model, timestamp)
			return offset === undefined ? { model } : seekTo(model, context, offset)
		},
		PickedSpeed: ({ speed }) => ({ model: { ...model, player: { ...model.player, speed } } }),
		ToggledSkipIdle: () => ({
			model: { ...model, player: { ...model.player, isSkippingIdle: !model.player.isSkippingIdle } },
		}),
		ClickedFullscreen: () => ({ model, commands: [ToggleReplayFullscreen.make({})] }),
		ChangedFullscreen: ({ isFullscreen }) => ({
			model: { ...model, player: { ...model.player, isFullscreen } },
		}),
		CompletedFullscreenToggle: () => ({ model }),
		FedTrailingEvents: () => ({ model }),
		ClickedRetryPlayer: () => {
			if (model.loader.backgroundFailure !== null)
				return syncRange(retryAt(model, model.player.currentMs), context, "Refresh")
			const entry = requestEntry(model, context, "Refresh")
			const ranged = syncRange(entry.model, context, "Refresh")
			return { model: ranged.model, commands: [...(entry.commands ?? []), ...(ranged.commands ?? [])] }
		},
		// `Load` asks again only for a failed slot; loaded or in-flight reads are kept.
		ClickedRetryDetail: () => requestEntry(model, context, "Load"),
		ClickedRetryTraces: () => requestStudio(model, context),
		PickedRailTab: ({ tab }) => ({ model: { ...model, railTab: tab, isEventLegendOpen: false } }),
		PickedEventFilter: ({ filter }) => ({
			model: { ...model, eventFilter: filter, openEventIndex: null },
		}),
		ChangedEventLegendOpen: ({ open }) => ({
			model: { ...model, isEventLegendOpen: open },
		}),
		ClickedEvent: ({ index, timestamp }) => {
			const toggled = { ...model, openEventIndex: model.openEventIndex === index ? null : index }
			const offset = realOffsetOf(toggled, timestamp)
			return offset === undefined ? { model: toggled } : seekTo(toggled, context, offset)
		},
		ToggledTraceSpans: ({ traceId, startTime }) => {
			const isOpen = model.expandedTraces.includes(traceId)
			const expandedTraces = isOpen
				? Arr.filter(model.expandedTraces, (id) => id !== traceId)
				: [...model.expandedTraces, traceId]
			// Opening the lane asks again after a failure.
			const cached = model.spans[traceId]
			const needsSpans = !isOpen && (cached === undefined || AsyncData.isFailure(cached))
			return {
				model: {
					...model,
					expandedTraces,
					spans: needsSpans ? { ...model.spans, [traceId]: AsyncData.Loading() } : model.spans,
				},
				commands: needsSpans ? [FetchReplayTraceSpans.make({ traceId, timestamp: startTime })] : [],
			}
		},
	})
