// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { hostFromUrl } from "@maple/ui/lib/replay"
import { formatClock } from "@maple/ui/lib/replay-format"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { encodeJson } from "@maple/views/data/request-key"
import { Button } from "@maple/views/kit/Button"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { docsUrl } from "../../../kit/docs"
import {
	COMPLETE_ATTRIBUTE,
	CONTROL_ATTRIBUTE,
	HOLD_ATTRIBUTE,
	IDLE_ATTRIBUTE,
	SPEED_ATTRIBUTE,
	TOTAL_ATTRIBUTE,
} from "../recording/replay-engine-mount"
import { MARKER_STYLES } from "../recording/replay-meta"
import { replayFormat } from "../recording/replay-window"
import type { PlayerStatus } from "./derive"
import {
	hasMoreChunks,
	isBuffering,
	loadedFromMs,
	loadedUntilMs,
	seedEvents,
	seedShiftMs,
	trailingRanges,
} from "./loader"
import { ReplayDetailMessage as Message } from "./messages"
import type { Model, Playback, ReplayDetail } from "./model"
import { FeedReplayEvents, MountReplayEngine } from "./mounts"

// The replay surface and its transport controls.

type H = Html.H<Message>

const SPEED_OPTIONS = Arr.map([0.5, 1, 2, 4, 8], (s) => ({ value: String(s), label: `${s}×` }))

/**
 * The playhead on the recording's own clock: the only part a playback tick moves. Skip-idle jumps the
 * engine over idle gaps but never shortens the scrubber, so its length holds still as ranges load.
 */
export type Playhead = Readonly<{ currentMs: number; totalMs: number }>

export const playheadOf = (model: Model): Playhead => ({
	currentMs:
		model.player.playback._tag === "Scrubbing" ? model.player.playback.previewMs : model.player.currentMs,
	totalMs: model.player.totalMs,
})

type Marker = Model["meta"]["actionMarkers"][number]
type Interval = Model["meta"]["inactiveIntervals"][number]

const IDLE_HATCH = "repeating-linear-gradient(45deg, transparent 0 2px, var(--media-idle-stripe) 2px 4px)"

/** `[left, width]` in percent of `totalMs` for the span `[fromMs, untilMs]`, clamped to the track. */
const spanPct = (fromMs: number, untilMs: number, totalMs: number): readonly [number, number] => {
	const leftPct = Num.ReducerMax.combine(
		0,
		Num.ReducerMin.combine(100, Num.multiply(Num.divideUnsafe(fromMs, totalMs), 100)),
	)
	return [
		leftPct,
		Num.ReducerMax.combine(
			0,
			Num.ReducerMin.combine(
				Num.subtract(100, leftPct),
				Num.multiply(Num.divideUnsafe(Num.subtract(untilMs, fromMs), totalMs), 100),
			),
		),
	]
}

const idleBandsView = (h: H, intervals: ReadonlyArray<Interval>, totalMs: number) =>
	h.div.class("absolute inset-0").children(
		totalMs <= 0
			? []
			: Arr.map(intervals, (interval, i) => {
					const [leftPct, widthPct] = spanPct(interval.start, interval.end, totalMs)
					return h.span
						.class("absolute inset-y-0 bg-foreground/25")
						.attr("title", "Idle")
						.key(`idle-${interval.start}-${i}`)
						.attr(
							"style",
							styleText({
								left: `${leftPct}%`,
								width: `${widthPct}%`,
								minWidth: "3px",
								backgroundImage: IDLE_HATCH,
							}),
						)
				}),
	)

const markersView = (h: H, markers: ReadonlyArray<Marker>, totalMs: number) =>
	h.div.class("absolute inset-0").children(
		totalMs <= 0
			? []
			: Arr.map(markers, (marker, i) =>
					h.span
						.class(
							cn(
								"absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-1 ring-card",
								MARKER_STYLES[marker.kind],
							),
						)
						.attr("title", marker.kind)
						.key(`${marker.kind}-${marker.ms}-${i}`)
						.attr(
							"style",
							styleText({
								left: `${Num.ReducerMin.combine(100, Num.ReducerMax.combine(0, Num.multiply(Num.divideUnsafe(marker.ms, totalMs), 100)))}%`,
							}),
						),
				),
	)

const bufferedView = (h: H, fromMs: number, untilMs: number, totalMs: number) => {
	if (totalMs <= 0 || untilMs <= fromMs) return h.div.class("absolute inset-0")
	const [leftPct, widthPct] = spanPct(fromMs, untilMs, totalMs)
	return h.div.class("absolute inset-0").children(
		h.span
			.class("absolute inset-y-0 rounded-full bg-foreground/20")
			.attr("title", "Downloaded")
			.attr("style", styleText({ left: `${leftPct}%`, width: `${widthPct}%` })),
	)
}

export const idleBandsTrack = (h: H, model: Model) =>
	idleBandsView(h, model.meta.inactiveIntervals, model.player.totalMs)

/** The downloaded, playable span under the progress fill, like a video's buffered range. */
export const bufferedTrack = (h: H, model: Model) =>
	bufferedView(
		h,
		model.loader.seedCount === 0 ? 0 : loadedFromMs(model),
		model.loader.seedCount === 0 ? 0 : Num.ReducerMin.combine(loadedUntilMs(model), model.player.totalMs),
		model.player.totalMs,
	)

export const markersTrack = (h: H, model: Model) =>
	markersView(h, model.meta.actionMarkers, model.player.totalMs)

/** The surface's centred note when there is nothing to play. */
const playerMessage = (h: H, children: ReadonlyArray<View.Content<Message> | string>, hasSpinner = false) =>
	HStack(h, { align: "center", justify: "center", className: "aspect-video w-full p-8" }).children(
		VStack(h, { gap: "3", align: "center", className: "max-w-sm text-center" }).children(
			h.div
				.class("grid size-11 place-items-center rounded-full bg-muted text-muted-foreground")
				.children(hasSpinner ? Spinner(h, "size-5") : Icon(h, "EyeIcon", { className: "size-5" })),
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				children,
			),
		),
	)

/** The failure in the app's error contract, retry when it can help. */
const playerError = (h: H, failure: LoadFailure) => {
	const canRetry = failure.recovery === "retry" || failure.recovery === "refresh"
	return HStack(h, { align: "center", justify: "center", className: "aspect-video w-full p-8" }).children(
		VStack(h, { gap: "3", align: "center", className: "max-w-sm text-center" })
			.attrs({ role: "alert", "aria-live": "polite" })
			.children(
				h.div
					.class(cn("grid size-11 place-items-center rounded-full", TONE_SOFT.crit))
					.children(Icon(h, "EyeIcon", { className: "size-5" })),
				h.div.class("space-y-1").children(
					Typography(h, { size: "sm", tone: "muted", weight: "medium", as: "p" }).children(
						failure.title,
					),
					Typography(h, {
						size: "sm",
						tone: "muted",
						as: "p",
						className: "leading-relaxed",
					}).children(failure.message),
				),
				canRetry
					? [
							Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on(
								"click",
								Message.ClickedRetryPlayer(),
							),
						]
					: [],
			),
	)
}

const statusOverlay = (h: H, status: PlayerStatus, failure: LoadFailure | null, sessionActive: boolean) => {
	if (status === "ready") return null
	const body =
		status === "loading"
			? playerMessage(h, ["Loading replay…"], true)
			: status === "error" && failure !== null
				? playerError(h, failure)
				: status === "empty"
					? playerMessage(
							h,
							[
								sessionActive
									? "Recording in progress. Frames appear as chunks finish uploading."
									: "This recording is too short to play back.",
							],
							sessionActive,
						)
					: playerMessage(h, [
							"This session wasn't recorded. Replay is off or unsampled for this app. Its traces and events are still below.",
							HStack(h, {
								align: "stretch",
								justify: "center",
								as: "span",
								className: "mt-2",
							}).children(DocsLink(h, docsUrl("sessionReplay"))),
						])
	return h.div.class("absolute inset-0 bg-surface-sunken").children(body)
}

const transportPlayback = ({ playback }: Model["player"]) =>
	playback._tag === "Scrubbing" ? playback.previous : playback

/** What the stage reads: everything but the playhead, so a tick reuses it. */
const stageOf = (model: Model) => ({
	control: model.player.control,
	speed: model.player.speed,
	isSkippingIdle: model.player.isSkippingIdle,
	playback: transportPlayback(model.player),
	isFullscreen: model.player.isFullscreen,
	totalMs: model.player.totalMs,
	inactiveIntervals: model.meta.inactiveIntervals,
	seedVersion: model.loader.seedVersion,
	seed: model.loader.seed,
	seekTargetMs: model.loader.seek?.targetMs ?? null,
	originMs: model.loader.originMs,
	seedCount: model.loader.seedCount,
	loaded: model.loader.loaded,
	complete: hasMoreChunks(model) ? "" : String(trailingRanges(model.loader).length),
})
type Stage = ReturnType<typeof stageOf>

type SurfaceState = Readonly<{ status: PlayerStatus; failure: LoadFailure | null; sessionActive: boolean }>

/** The engine's element, keyed by its seed so a new seed mounts a new engine; the Model drives it. */
const engineMount = (h: H, stage: Stage, session: ReplayDetail, status: PlayerStatus, isHolding: boolean) => {
	const attributes = {
		class: "absolute inset-0",
		[`data-${CONTROL_ATTRIBUTE}`]: stage.control,
		[`data-${SPEED_ATTRIBUTE}`]: String(stage.speed),
		[`data-${IDLE_ATTRIBUTE}`]: encodeJson(stage.isSkippingIdle ? stage.inactiveIntervals : []),
		[`data-${HOLD_ATTRIBUTE}`]: String(isHolding),
		[`data-${TOTAL_ATTRIBUTE}`]: String(stage.totalMs),
		[`data-${COMPLETE_ATTRIBUTE}`]: stage.complete,
	}
	return status === "ready"
		? h.div
				.key(`engine-${stage.seedVersion}`)
				.attrs(attributes)
				.onMount(
					MountReplayEngine({
						seedVersion: stage.seedVersion,
						events: seedEvents(stage),
						format: replayFormat(session.resourceAttributes),
						startAtMs: stage.seekTargetMs,
						shiftMs: seedShiftMs(stage),
					}),
				)
		: h.div.key("engine-idle").attrs(attributes)
}

const playOverlay = (h: H, stage: Stage) =>
	// The transport bar holds the keyboard play control; this click surface stays out of tab order.
	Pressable(h, { className: "group absolute inset-0 grid place-items-center" })
		.attrs({ "aria-hidden": "true", tabindex: String(-1) })
		.on("click", Message.ClickedPlay())
		.children(
			h.span
				.class(
					cn(
						"grid size-16 place-items-center rounded-full bg-media-scrim text-on-fill backdrop-blur-sm transition-opacity duration-200",
						stage.playback._tag === "Playing"
							? "opacity-0 group-hover:opacity-70"
							: "opacity-100",
					),
				)
				.children(
					stage.playback._tag === "Finished"
						? Icon(h, "ArrowPathIcon", { className: "size-7" })
						: stage.playback._tag === "Playing"
							? Icon(h, "MediaPauseIcon", { className: "size-7" })
							: Icon(h, "MediaPlayIcon", { className: "size-7 translate-x-0.5" }),
				),
		)

const urlBar = (h: H, urlInitial: string) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "border-b border-border bg-surface-sunken px-3.5 py-2.5",
	}).children(
		HStack(h, { gap: "1.5" })
			.attr("aria-hidden", "true")
			.children(
				h.span.class("size-3 rounded-full bg-window-dot-close"),
				h.span.class("size-3 rounded-full bg-window-dot-minimize"),
				h.span.class("size-3 rounded-full bg-window-dot-zoom"),
			),
		HStack(h, {
			gap: "2",
			align: "center",
			shrink: true,
			grow: true,
			className:
				"rounded-md bg-surface-float backdrop-blur-sm px-2.5 py-1 text-xs text-muted-foreground ring-1 ring-inset ring-border",
		}).children(
			Icon(h, "GlobeIcon", { className: "size-3.5 shrink-0" }),
			Typography(h, { mono: true, truncate: true }).children(
				urlInitial ? hostFromUrl(urlInitial) : "about:blank",
			),
		),
	)

const stageView = (
	h: H,
	stage: Stage,
	session: ReplayDetail,
	status: PlayerStatus,
	failure: LoadFailure | null,
	sessionActive: boolean,
	isHolding: boolean,
) => {
	const overlay = statusOverlay(h, status, failure, sessionActive)
	return h.div
		.class(
			cn(
				"relative w-full overflow-hidden bg-media",
				stage.isFullscreen ? "min-h-0 flex-1" : "aspect-video",
			),
		)
		.children(
			engineMount(h, stage, session, status, isHolding),
			status === "ready" ? [playOverlay(h, stage)] : [],
			overlay === null ? [] : [overlay],
			Arr.map(trailingRanges(stage), (range) =>
				h.span
					.attr("hidden", "")
					.key(`feed-${range.key}`)
					.onMount(FeedReplayEvents({ events: range.events })),
			),
		)
}

/** Browser chrome over the recording. */
export const replaySurface = (h: H, model: Model, session: ReplayDetail, state: SurfaceState) => {
	const { isFullscreen } = model.player
	const isHolding = model.player.playback._tag === "Playing" && isBuffering(model)
	return Panel(h, {
		className: cn("block", isFullscreen && "flex h-dvh w-screen flex-col"),
		raised: true,
		joined: "bottom",
		bleed: isFullscreen,
	})
		.attr("data-replay-figure", "")
		.children(
			urlBar(h, session.urlInitial),
			stageView(
				h,
				stageOf(model),
				session,
				state.status,
				state.failure,
				state.sessionActive,
				isHolding,
			),
			isFullscreen && state.status !== "unrecorded" ? [replayControls(h, model, false)] : [],
		)
}

/** Shared semantics and hit area for the transport and the timeline ruler. */
export const scrubSurface = (h: H, model: Model, surface: "transport" | "timeline") => {
	const { totalMs, currentMs } = playheadOf(model)
	const disabled = totalMs <= 0 || model.player.playback._tag === "Buffering"
	return h.div
		.class(
			cn(
				"group/scrub touch-none select-none rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
				surface === "transport"
					? "relative h-11 min-w-0 flex-1"
					: "absolute inset-y-0 right-0 left-28 sm:left-36",
				disabled ? "cursor-default" : "cursor-pointer active:cursor-grabbing",
			),
		)
		.attrs({
			role: "slider",
			"aria-label": surface === "transport" ? "Seek" : "Seek on timeline",
			"aria-valuemin": "0",
			"aria-valuemax": String(Num.round(totalMs, 0)),
			"aria-valuenow": String(Num.round(currentMs, 0)),
			"aria-valuetext": `${formatClock(currentMs)} of ${formatClock(totalMs)}`,
			"aria-keyshortcuts": "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Home End",
			"aria-disabled": disabled ? "true" : "false",
			tabindex: disabled ? "-1" : "0",
			"data-replay-scrub": surface,
		})
}

export const scrubHandle = (h: H, pct: number, timeline: boolean) => [
	h.span
		.class(
			cn(
				"absolute z-10 size-3.5 -translate-x-1/2 -translate-y-1/2 cursor-grab rounded-full border-2 border-primary bg-card shadow-raised active:cursor-grabbing group-hover/scrub:ring-4 group-focus-visible/scrub:ring-4 group-active/scrub:ring-4 ring-primary-a3",
				timeline ? "bottom-1" : "top-1/2",
			),
		)
		.attr("data-replay-handle", "")
		.attr("style", styleText({ left: `${pct}%` })),
	h.div
		.class(
			cn(
				"pointer-events-none absolute z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-foreground px-2 py-1 text-2xs tabular-nums text-background shadow-raised",
				timeline ? "top-0" : "bottom-full",
			),
		)
		.attrs({ "aria-hidden": "true", "data-replay-preview": "", hidden: "" }),
]

const scrubber = (h: H, model: Model) => {
	const playhead = playheadOf(model)
	const pct =
		playhead.totalMs > 0
			? Num.ReducerMin.combine(
					100,
					Num.multiply(Num.divideUnsafe(playhead.currentMs, playhead.totalMs), 100),
				)
			: 0
	return scrubSurface(h, model, "transport").children(
		h.div
			.class("absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted")
			.children(
				bufferedTrack(h, model),
				idleBandsTrack(h, model),
				h.div
					.class("relative h-full rounded-full bg-primary")
					.attr("style", styleText({ width: `${pct}%` })),
			),
		markersTrack(h, model),
		scrubHandle(h, pct, false),
	)
}

/** While a seek rebuilds the engine there is nothing to pause yet: Play, disabled. */
const playButton = (h: H, playback: Playback) => {
	const label = playback._tag === "Finished" ? "Replay" : playback._tag === "Playing" ? "Pause" : "Play"
	return IconButton(
		h,
		{
			label,
			isDisabled: playback._tag === "Buffering",
			variant: "default",
			size: "icon",
			shape: "pill",
		},
		[
			playback._tag === "Finished"
				? Icon(h, "ArrowPathIcon")
				: playback._tag === "Playing"
					? Icon(h, "MediaPauseIcon")
					: Icon(h, "MediaPlayIcon", { className: "translate-x-px" }),
		],
	)
		.attr("aria-keyshortcuts", "Space K")
		.attrs(tooltipTrigger(`${label} · Space`))
		.on("click", Message.ClickedPlay())
}

const settings = (h: H, speed: number, isSkippingIdle: boolean, isFullscreen: boolean) =>
	HStack(h, { wrap: true, gap: "1", className: "sm:gap-2" }).children(
		SegmentedSelect(h, {
			size: "sm",
			ariaLabel: "Playback speed",
			className: "shrink-0 max-sm:[&_button]:px-1.5",
			options: SPEED_OPTIONS,
			value: String(speed),
			onChange: (value) => Message.PickedSpeed({ speed: Number(value) }),
		}),
		FilterChip(h, { size: "xs", isPressed: isSkippingIdle, onClick: Message.ToggledSkipIdle() }, [
			"Skip idle",
		]),
		IconButton(
			h,
			{
				label: isFullscreen ? "Exit fullscreen" : "Enter fullscreen",
				size: "icon",
				variant: "ghost-muted",
			},
			[Icon(h, isFullscreen ? "MinimizeIcon" : "MaximizeIcon")],
		)
			.attr("aria-keyshortcuts", "F")
			.attrs(tooltipTrigger(isFullscreen ? "Exit fullscreen · F" : "Enter fullscreen · F"))
			.on("click", Message.ClickedFullscreen()),
	)

/** Play, scrubber, clock, speed, skip idle, fullscreen. */
export const replayControls = (h: H, model: Model, isDetached: boolean) => {
	const { player } = model
	const playhead = playheadOf(model)
	return HStack(h, {
		wrap: true,
		justify: "between",
		className: cn("gap-x-3 gap-y-1 bg-card px-2 py-1.5 sm:px-3", !isDetached && "border-t border-border"),
	}).children(
		HStack(h, { shrink: true, gap: "3", className: "flex-[1_1_21rem]" }).children(
			playButton(h, transportPlayback(player)),
			scrubber(h, model),
			HStack(h, {
				gap: "1",
				align: "center",
				className: "shrink-0 text-xs tabular-nums text-muted-foreground",
			}).children(
				Typography(h, { tone: "foreground", className: "text-right" })
					.attr("style", styleText({ minWidth: `${formatClock(playhead.totalMs).length}ch` }))
					.children(formatClock(playhead.currentMs)),
				h.span.class("opacity-50").children("/"),
				h.span.children(formatClock(playhead.totalMs)),
			),
		),
		settings(h, player.speed, player.isSkippingIdle, player.isFullscreen),
	)
}

/** The controls flush under the surface (hidden in fullscreen). */
export const replayTransport = (h: H, model: Model, status: PlayerStatus) =>
	model.player.isFullscreen || status === "unrecorded"
		? null
		: Panel(h, { joined: "top", className: "overflow-visible" }).children(replayControls(h, model, true))
