/**
 * What the frame says about the server: the sidebar's ingest pill and the stale-data notice that
 * floats over the views when they show older results than asked for, and why.
 */
import { formatRelativeFrom } from "@maple/ui/lib/time-format"
import type { Tone } from "@maple/ui/lib/tone"
import { Number as Num, Option } from "effect"
import type { TimeFormat } from "../lib/local-time"
import { MISSES_BEFORE_DOWN, type ServerState } from "../server/state"

/** Newer than this reads as live: wider than the default metric export interval (60 s). */
const FRESH_MS = 90_000

export type IngestTone = "live" | "idle" | "warn" | "down"

export type PillState = Readonly<{ tone: IngestTone; label: string; title: string }>

export const STATUS_TONE = { live: "ok", idle: "neutral", warn: "warn", down: "crit" } satisfies Record<
	IngestTone,
	Tone
>

/** The ingest pill's label and tone: is the server up, and is telemetry arriving? */
export const describeStatus = (maybeState: Option.Option<ServerState>, port: string): PillState => {
	if (Option.isNone(maybeState))
		return { tone: "idle", label: "Connecting", title: `Looking for Maple Local on port ${port}` }
	const data = maybeState.value
	const last = data.lastIngestAtMs
	const lastLabel = last === null ? null : formatRelativeFrom(last, data.checkedAtMs)
	if (data.reachability === "refused")
		return data.misses >= MISSES_BEFORE_DOWN || !data.hasConnected
			? {
					tone: "down",
					label: "Offline",
					title: `Nothing is answering on port ${port}. Is maple start running?`,
				}
			: { tone: "warn", label: "Reconnecting", title: `Maple Local on port ${port} stopped answering` }
	if (data.reachability === "rejected")
		return {
			tone: "down",
			label: `Refused (${data.rejection?.status ?? "4xx"})`,
			title: data.rejection?.detail || "Maple Local refused this page",
		}
	if (data.reachability === "failing")
		return {
			tone: "warn",
			label: "Server error",
			title: data.rejection?.detail || `Maple Local answered ${data.rejection?.status ?? "5xx"}`,
		}
	if (data.reachability === "busy")
		return {
			tone: "warn",
			label: "Busy",
			title: "Maple Local is running a slow query and will answer when it finishes",
		}
	if (last !== null && Num.subtract(data.checkedAtMs, last) < FRESH_MS)
		return { tone: "live", label: "Receiving", title: `Last telemetry arrived ${lastLabel}` }
	if (lastLabel !== null)
		return {
			tone: "idle",
			label: `Last data ${lastLabel}`,
			title: `Connected on port ${port}. Nothing new has arrived since ${lastLabel}.`,
		}
	return {
		tone: "idle",
		label: "Waiting for data",
		title: data.legacy
			? `Connected on port ${port}. No spans or logs in the last 10 minutes.`
			: `Connected on port ${port}. Nothing has been sent since the server started.`,
	}
}

const dayKey = (format: TimeFormat, ms: number) =>
	new Intl.DateTimeFormat("en-US", {
		timeZone: format.timeZone,
		year: "numeric",
		month: "numeric",
		day: "numeric",
	}).format(ms)

/** "20:14" today, "Oct 14, 20:14" before that. */
export const formatAsOf = (format: TimeFormat, ms: number, nowMs: number): string => {
	const isSameDay = dayKey(format, ms) === dayKey(format, nowMs)
	const options: Intl.DateTimeFormatOptions = isSameDay
		? { hour: "2-digit", minute: "2-digit" }
		: { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
	return new Intl.DateTimeFormat(format.locale, { ...options, timeZone: format.timeZone }).format(ms)
}

/** What the views show, and how old it is. */
export type ShownData = Readonly<{
	/** Fetch time of the oldest result on screen, or null when it is not known. */
	shownAsOfMs: number | null
	/** Fetch time of the oldest result standing in for one that has not loaded or failed to refresh. */
	staleAsOfMs: number | null
	/** A shown result's refresh failed. */
	refreshFailed: boolean
}>

/**
 * Native pages keep their reads in Effect UI queries, which the root cannot see into: the notice
 * knows only that the server is gone.
 */
export const UNKNOWN_SHOWN: ShownData = { shownAsOfMs: null, staleAsOfMs: null, refreshFailed: false }

export type Notice = Readonly<{ tone: Tone; text: string; isRetrying: boolean }>

/** `describeNotice`: none while nothing on screen is older than asked for. */
export const describeNotice = (
	input: Readonly<{
		isDisconnected: boolean
		isBusy: boolean
		shown: ShownData
		nowMs: number
		timeFormat: TimeFormat
	}>,
): Notice | null => {
	const asOf = (ms: number | null) =>
		ms === null ? "" : ` Showing results from ${formatAsOf(input.timeFormat, ms, input.nowMs)}.`
	const { shown } = input
	if (input.isDisconnected)
		return { tone: "crit", text: `Can't reach Maple Local.${asOf(shown.shownAsOfMs)}`, isRetrying: true }
	if (shown.staleAsOfMs === null) return null
	if (shown.refreshFailed)
		return { tone: "warn", text: `Couldn't refresh.${asOf(shown.staleAsOfMs)}`, isRetrying: true }
	if (input.isBusy)
		return { tone: "warn", text: `Maple Local is busy.${asOf(shown.staleAsOfMs)}`, isRetrying: false }
	return { tone: "neutral", text: `Loading newer results.${asOf(shown.staleAsOfMs)}`, isRetrying: false }
}
