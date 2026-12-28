import { formatWarehouseDateTime } from "@maple/query-client"
import { isSessionLive, sessionDurationMs } from "@maple/ui/lib/replay-format"
import { parseChTimestampMs } from "../recording/replay-timeline"
import { Number as Num, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { classifyUnplayable } from "../recording/replay-meta"
import { manifestDurationMs } from "../recording/replay-range"
import { recordedMarker, type ReplayPartitionWindow, replayPartitionWindow } from "../recording/replay-window"
import { chunksOf, neededFailure, seedEvents } from "./loader"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { Model, ReplayDetail } from "./model"
import { MAX_SESSION_MS } from "@maple/domain/query-engine"

export type PlayerStatus = "loading" | "error" | "empty" | "unrecorded" | "ready"

export const windowOf = (model: Model): ReplayPartitionWindow | undefined =>
	replayPartitionWindow(model.search.t)

const TRACE_WINDOW_MARGIN_MS = Num.multiply(Num.multiply(15, 60), 1000)

/**
 * The trace bars' window: the session's own span plus slack.
 * Far tighter than the `t` hint's day, which the summaries query read and timed out on.
 */
export const traceWindowOf = (model: Model, session: ReplayDetail): ReplayPartitionWindow | undefined => {
	const startMs = parseChTimestampMs(session.startTime)
	if (!Number.isFinite(startMs)) return windowOf(model)
	const endMs = Num.sum(startMs, durationOf(session) ?? MAX_SESSION_MS)
	return {
		windowStart: formatWarehouseDateTime(Num.subtract(startMs, TRACE_WINDOW_MARGIN_MS)),
		windowEnd: formatWarehouseDateTime(Num.sum(endMs, TRACE_WINDOW_MARGIN_MS)),
	}
}

export const detailOf = (model: Model): ReplayDetail | undefined =>
	Option.getOrUndefined(Option.flatMap(AsyncData.getData(model.detail.data), Option.fromNullishOr))

const livenessOf = (session: ReplayDetail) => ({
	status: session.status,
	lastActivityAt: session.lastActivityAt,
	startTime: session.startTime,
	durationMs: session.durationMs,
})

export const isActive = (model: Pick<Model, "nowMs">, session: ReplayDetail): boolean =>
	isSessionLive(livenessOf(session), model.nowMs)

export const durationOf = (session: ReplayDetail): number | null => sessionDurationMs(livenessOf(session))

export const labelOf = (session: ReplayDetail): string =>
	session.userName || session.userEmail || session.userId || "Anonymous session"

export const playerStatus = (
	model: Model,
	session: ReplayDetail,
): { status: PlayerStatus; failure: LoadFailure | null } => {
	const recorded = recordedMarker(session.resourceAttributes)
	const sessionActive = isActive(model, session)
	const rangeFailure = AsyncData.isFailure(model.loader.range.data) && model.loader.queue.length > 0
	if (rangeFailure && model.loader.range.data._tag === "Failure")
		return { status: "error", failure: model.loader.range.data.error }
	const needed = neededFailure(model)
	if (needed !== null) return { status: "error", failure: needed }
	return AsyncData.matchData(model.manifest.data, {
		onEmpty: () => ({ status: "loading", failure: null }),
		onFailure: (failure) => ({ status: "error", failure }),
		onData: (manifest) => {
			const chunkCount = manifest.chunks.length
			if (chunkCount === 0)
				return { status: classifyUnplayable({ recorded, chunkCount, sessionActive }), failure: null }
			const seed = seedEvents(model.loader)
			if (seed.length >= 2) return { status: "ready", failure: null }
			return seed.length > 0
				? { status: classifyUnplayable({ recorded, chunkCount, sessionActive }), failure: null }
				: { status: "loading", failure: null }
		},
	})
}

/** Still recording with nothing to play yet: the page promises the frames as they upload. */
export const isAwaitingFrames = (model: Model): boolean => {
	const session = detailOf(model)
	return (
		session !== undefined && isActive(model, session) && playerStatus(model, session).status === "empty"
	)
}

export const manifestTotalMs = (model: Model): number => manifestDurationMs(chunksOf(model))

/** A warehouse timestamp as a real offset into a recording `totalMs` long from `startTime`, clamped. */
export const realOffsetFrom = (startTime: number, totalMs: number, timestamp: string): number | undefined => {
	const epoch = parseChTimestampMs(timestamp)
	if (Number.isNaN(epoch)) return undefined
	return Num.ReducerMax.combine(0, Num.ReducerMin.combine(Num.subtract(epoch, startTime), totalMs))
}

/** The clock events and traces are placed on: the recording's, or the session's own when none plays. */
export const clockWindowOf = (model: Model): { readonly startTime: number; readonly totalMs: number } => {
	const session = detailOf(model)
	const startMs = session === undefined ? Number.NaN : parseChTimestampMs(session.startTime)
	return model.player.totalMs > 0 || session === undefined || !Number.isFinite(startMs)
		? { startTime: model.meta.startTime, totalMs: model.player.totalMs }
		: { startTime: startMs, totalMs: durationOf(session) ?? MAX_SESSION_MS }
}

export const realOffsetOf = (model: Model, timestamp: string): number | undefined =>
	realOffsetFrom(model.meta.startTime, model.player.totalMs, timestamp)
