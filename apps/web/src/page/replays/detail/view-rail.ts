import { countLabel, EMPTY_VALUE, formatDuration } from "@maple/ui/lib/format"
import { httpStatusTone } from "@maple/ui/lib/http"
import { latencyLevel } from "@maple/ui/lib/latency-tone"
import { formatClock } from "@maple/ui/lib/replay-format"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import { TONE_FILL, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { AsyncData } from "foldkit"
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html"
import { AppRoute, hrefOf } from "../../../route"
import { stableSlice } from "../../kit/stable-slice"
import { emptyMessage } from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { httpSpanLabel } from "@maple/views/ui/http-span-label"
import { icon, type IconName } from "@maple/views/ui/icon"
import { iconButton } from "@maple/views/ui/icon-button"
import { inlineCode } from "@maple/views/ui/inline-code"
import { meter } from "@maple/views/ui/meter"
import { pressable } from "@maple/views/ui/pressable"
import { dividedList } from "@maple/views/ui/rule"
import { skeleton } from "@maple/views/ui/skeleton"
import { textLink } from "@maple/views/ui/text-link"
import { badge } from "@maple/views/ui/display"
import * as ToggleGroup from "@maple/views/ui/toggle-group"
import { MARKER_SOFT, MARKER_TEXT } from "../../../native/pages/replays/recording/replay-meta"
import { realOffsetFrom } from "../../../native/pages/replays/detail/derive"
import { Message } from "./message"
import type { EventFilter, EventRow, Model, RailTab, ReplayDetail, TraceSummary } from "../../../native/pages/replays/detail/model"
import { sessionTab } from "./view-session"
import { noLinkedTraces } from "./view-timeline"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { scrollRegion } from "@maple/views/ui/scroll-region"
import { Array as Arr, Record as Rec, String as Str } from "effect"

// The session rail: Events, Traces and Session tabs.
// TODO(rail-virtualize): the event list renders every row; long sessions should virtualize.
// TODO(event-legend): the kind legend's popover (hover or click on the info mark) is not ported.

type H = HtmlBuilder<Message>

const KIND_FILTERS = ["custom", "console", "network", "error"] as const

const FILTER_LABELS = {
	all: "All events",
	custom: "Product events",
	console: "Console messages",
	network: "Network requests",
	error: "Errors",
} satisfies Record<EventFilter, string>

// Event kinds are categories, so they take the timeline markers' chart hues; network has no marker.
const EVENT_KIND_VISUALS = {
	navigation: { icon: "PixelWindowIcon", tone: MARKER_TEXT.nav, selected: MARKER_SOFT.nav },
	click: { icon: "PixelCrosshairsIcon", tone: MARKER_TEXT.click, selected: MARKER_SOFT.click },
	network: { icon: "PixelNodesIcon", tone: "text-chart-5", selected: "bg-chart-5/15 text-chart-5" },
	custom: { icon: "PixelSparkleIcon", tone: "text-primary", selected: "bg-primary-a2 text-primary" },
	console: {
		icon: "PixelBracketsCurlyIcon",
		tone: "text-muted-foreground",
		selected: "bg-muted text-foreground",
	},
	error: {
		icon: "PixelTriangleWarningIcon",
		tone: "text-severity-error",
		selected: "bg-severity-error-a2 text-severity-error",
	},
} as const satisfies Record<string, { icon: IconName; tone: string; selected: string }>

const splitUrl = (url: string): { lead: string; trail: string } =>
	URL.canParse(url)
		? (({ pathname, search, host }) => ({ lead: `${pathname}${search}`, trail: host }))(new URL(url))
		: { lead: url, trail: "" }

const isFailedRequest = (ev: EventRow): boolean =>
	ev.type === "network" && (httpStatusTone(ev.netStatus) === "crit" || ev.netStatus === 0)

const eventVisual = (ev: EventRow): { icon: IconName; tone: string; lead: string; trail: string } => {
	switch (ev.type) {
		case "navigation":
			// Mobile SDKs leave `url` empty and put the screen name in `message`.
			return { ...EVENT_KIND_VISUALS.navigation, ...splitUrl(ev.url || ev.message) }
		case "click":
			return {
				...EVENT_KIND_VISUALS.click,
				lead: ev.targetText || ev.targetSelector || "click",
				trail: ev.targetText ? ev.targetSelector : "",
			}
		case "network": {
			const { lead, trail } = splitUrl(ev.netUrl)
			return {
				...EVENT_KIND_VISUALS.network,
				tone: isFailedRequest(ev) ? EVENT_KIND_VISUALS.error.tone : EVENT_KIND_VISUALS.network.tone,
				lead: ev.netMethod ? `${ev.netMethod} ${lead}` : lead,
				trail,
			}
		}
		case "error":
			return { ...EVENT_KIND_VISUALS.error, lead: ev.message, trail: "" }
		case "custom":
			return { ...EVENT_KIND_VISUALS.custom, lead: ev.message, trail: "" }
		case "console": {
			const tone =
				ev.level === "error"
					? EVENT_KIND_VISUALS.error.tone
					: ev.level === "warn"
						? TONE_TEXT.warn
						: EVENT_KIND_VISUALS.console.tone
			return { ...EVENT_KIND_VISUALS.console, tone, lead: ev.message, trail: "" }
		}
		default:
			return { ...EVENT_KIND_VISUALS.console, lead: ev.message || ev.url, trail: "" }
	}
}

const statusTone = (status: number): string => {
	const tone = status === 0 ? "crit" : httpStatusTone(status)
	return tone === "neutral" ? "text-severity-info" : TONE_TEXT[tone]
}

const formatNetDuration = (ms: number): string => formatDuration(ms)

const isSlowRequest = (ms: number): boolean => {
	const level = latencyLevel(ms, "p95")
	return level === "slow" || level === "critical"
}

/** What the rail reads: no playhead, so a playback tick reuses the whole rail. */
const railOf = stableSlice((model: Model) => ({
	sessionId: model.sessionId,
	copies: model.copies,
	railTab: model.railTab,
	eventFilter: model.eventFilter,
	openEventIndex: model.openEventIndex,
	transcript: model.transcript,
	traceSummaries: model.traceSummaries,
	startTime: model.meta.startTime,
	totalMs: model.player.totalMs,
}))
type RailView = ReturnType<typeof railOf>

/** A warehouse timestamp's clock offset in the recording. */
const clockAt = (model: RailView, timestamp: string): string => {
	const offset = realOffsetFrom(model.startTime, model.totalMs, timestamp)
	return offset === undefined ? EMPTY_VALUE : formatClock(offset)
}

const filterButton = (
	h: H,
	config: Readonly<{
		filter: EventFilter
		isActive: boolean
		count: number
		tone: string
		selected: string
	}>,
	children: ReadonlyArray<Html>,
): Html =>
	pressable(
		h,
		{
			onClick: Message.PickedEventFilter({ filter: config.filter }),
			isSelected: config.isActive,
			label: `${FILTER_LABELS[config.filter]} (${config.count})`,
			className: cn(
				"flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5",
				config.isActive
					? config.selected
					: cn(config.tone, "hover:bg-surface-sunken active:bg-surface-sunken"),
				config.count === 0 && !config.isActive && "text-muted-foreground opacity-45",
			),
		},
		[...children, typography(h, { size: "3xs", numeric: true }, [String(config.count)])],
	)

const filterBar = (h: H, model: RailView, events: ReadonlyArray<EventRow>): Html => {
	const countOf = (filter: EventFilter) =>
		filter === "all" ? events.length : Arr.filter(events, (ev) => ev.type === filter).length
	return hstack(
		h,
		{
			gap: "0.5",
			align: "center",
			className: "sticky top-0 z-10 shrink-0 border-b border-border bg-card px-2 py-1",
		},
		[
			filterButton(
				h,
				{
					filter: "all",
					isActive: model.eventFilter === "all",
					count: countOf("all"),
					tone: "text-muted-foreground",
					selected: "bg-muted text-foreground",
				},
				[typography(h, { size: "2xs", weight: "medium" }, ["All"])],
			),
			...Arr.map(KIND_FILTERS, (filter) =>
				filterButton(
					h,
					{
						filter,
						isActive: model.eventFilter === filter,
						count: countOf(filter),
						tone: EVENT_KIND_VISUALS[filter].tone,
						selected: EVENT_KIND_VISUALS[filter].selected,
					},
					[
						icon(h, EVENT_KIND_VISUALS[filter].icon, {
							size: 14,
							attributes: [h.AriaHidden(true)],
						}),
					],
				),
			),
			iconButton(
				h,
				{
					label: "What the event icons mean",
					size: "icon-xs",
					hasTooltip: false,
					variant: "ghost-muted",
					className: "ml-auto size-5 sm:size-5 data-[popup-open]:bg-muted",
					attributes: [
						h.AriaHasPopup("dialog"),
						h.AriaExpanded(false),
						h.DataAttribute("base-ui-popover-trigger", ""),
					],
				},
				[icon(h, "CircleInfoIcon", { size: 14 })],
			),
		],
	)
}

const eventDetail = (h: H, ev: EventRow): Html => {
	const fullUrl = ev.type === "network" ? ev.netUrl : ev.url
	const props = ev.type === "custom" ? Rec.toEntries(parseAttributes(ev.attributes)) : []
	return vstack(h, { gap: "1.5", className: "px-3 pb-2.5 pl-12.5" }, [
		...(fullUrl
			? [typography(h, { size: "2xs", tone: "muted", className: "break-all leading-4" }, [fullUrl])]
			: []),
		...(ev.type === "click" && ev.targetText && ev.targetSelector
			? [
					typography(h, { size: "2xs", tone: "muted", className: "break-all leading-4" }, [
						ev.targetSelector,
					]),
				]
			: []),
		...(ev.type === "console"
			? [
					typography(
						h,
						{ size: "2xs", tone: "soft", className: "whitespace-pre-wrap break-words leading-4" },
						[ev.message],
					),
				]
			: []),
		...(ev.type === "error" && ev.errorStack
			? [
					typography(
						h,
						{ size: "2xs", tone: "muted", className: "whitespace-pre-wrap leading-4" },
						[Arr.join(Str.split("\n")(ev.errorStack).slice(0, 3), "\n")],
					),
				]
			: []),
		...(props.length > 0
			? [
					hstack(
						h,
						{
							align: "stretch",
							wrap: true,
							as: "span",
							className: "gap-x-2 gap-y-0.5 text-2xs text-muted-foreground",
						},
						Arr.map(props, ([key, value]) =>
							h.span([h.Key(key)], [key, "=", typography(h, { tone: "soft" }, [value])]),
						),
					),
				]
			: []),
		...(ev.traceId
			? [
					badge(
						h,
						{
							href: hrefOf(
								AppRoute.Trace({ traceId: ev.traceId, search: { t: ev.timestamp } }),
							),
							variant: "meta",
							size: "xs",
							weight: "normal",
							className: "h-auto w-fit px-2 py-0.5 sm:h-auto",
						},
						["Open trace"],
					),
				]
			: []),
	])
}

const eventLine = (h: H, model: RailView, ev: EventRow, index: number, showNetworkBar: boolean): Html => {
	const visual = eventVisual(ev)
	const isError = ev.type === "error" || isFailedRequest(ev)
	const isOpen = model.openEventIndex === index
	return h.li(
		[h.Key(`${index}`), h.Class(cn("relative", isError && "bg-severity-error-a1"))],
		[
			...(isError
				? [
						h.span(
							[
								h.AriaHidden(true),
								h.Class("absolute inset-y-0 left-0 w-0.5 bg-severity-error"),
							],
							[],
						),
					]
				: []),
			pressable(
				h,
				{
					onClick: Message.ClickedEvent({ index, timestamp: ev.timestamp }),
					className:
						"flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
					attributes: [h.AriaExpanded(isOpen), h.Title("Seek replay to this moment")],
				},
				[
					h.span(
						[h.Class("w-[30px] shrink-0 text-3xs tabular-nums text-muted-foreground")],
						[clockAt(model, ev.timestamp)],
					),
					h.span(
						[h.Class("grid size-4 shrink-0 place-items-center")],
						[icon(h, visual.icon, { size: 16, className: visual.tone })],
					),
					hstack(
						h,
						{
							gap: "1.5",
							align: "baseline",
							shrink: true,
							grow: true,
							as: "span",
							className: "truncate",
						},
						[
							h.span(
								[
									h.Class(
										cn("truncate", isError ? "text-severity-error" : "text-foreground"),
									),
								],
								[visual.lead],
							),
							...(visual.trail
								? [
										typography(h, { size: "3xs", tone: "muted", className: "shrink-0" }, [
											visual.trail,
										]),
									]
								: []),
						],
					),
					hstack(
						h,
						{
							gap: "1.5",
							align: "center",
							justify: "end",
							as: "span",
							className: "w-20 shrink-0 text-3xs tabular-nums",
						},
						ev.type === "network"
							? [
									h.span(
										[h.Class(cn("font-semibold", statusTone(ev.netStatus)))],
										[ev.netStatus !== 0 ? String(ev.netStatus) : "ERR"],
									),
									h.span(
										[
											h.Class(
												cn(
													isError || isSlowRequest(ev.netDurationMs)
														? cn("font-semibold", TONE_TEXT.warn)
														: "text-muted-foreground",
													isError && TONE_TEXT.crit,
												),
											),
										],
										[formatNetDuration(ev.netDurationMs)],
									),
								]
							: ev.type === "console" && ev.level
								? [h.span([h.Class(visual.tone)], [ev.level])]
								: [],
					),
				],
			),
			...(showNetworkBar && ev.type === "network"
				? [
						h.span(
							[h.Class("block px-3 pb-1.5 pl-12.5")],
							[
								meter(h, {
									value: ev.netDurationMs,
									max: 3000,
									minVisible: 2,
									fillClassName: isError
										? TONE_FILL.crit
										: isSlowRequest(ev.netDurationMs)
											? TONE_FILL.warn
											: "bg-chart-1",
									track: "muted",
									className: "h-[3px] w-full",
								}),
							],
						),
					]
				: []),
			...(isOpen ? [eventDetail(h, ev)] : []),
		],
	)
}

const eventsTab = (h: H, model: RailView): Html =>
	AsyncData.matchData(model.transcript.data, {
		onEmpty: () => skeleton(h, "m-3 min-h-0 flex-1 rounded-md"),
		onFailure: (failure) =>
			errorState(h, { failure, title: "Couldn't load session events", className: "flex-1 border-0" }),
		onData: (events) => {
			const filter = model.eventFilter
			const rows = filter === "all" ? events : Arr.filter(events, (ev) => ev.type === filter)
			return vstack(h, { grow: true, className: "min-h-0" }, [
				filterBar(h, model, events),
				rows.length === 0
					? h.div(
							[
								h.Class(
									"grid flex-1 place-items-center p-6 text-center text-sm text-muted-foreground",
								),
							],
							[
								`No ${filter === "all" ? "events" : Str.toLowerCase(FILTER_LABELS[filter])} in this session.`,
							],
						)
					: scrollRegion(h, {}, [
							dividedList(
								h,
								{ as: "ul", bordered: false, className: "relative font-mono text-xs" },
								Arr.map(rows, (ev, index) =>
									eventLine(h, model, ev, index, filter === "network"),
								),
							),
						]),
			])
		},
	})

const traceListRow = (h: H, model: RailView, summary: TraceSummary): Html => {
	const isError = summary.hasError > 0
	return h.li(
		[
			h.Key(summary.traceId),
			h.Class(
				cn(
					"relative flex flex-col gap-0.5 px-3 py-2.5 hover:bg-surface-sunken active:bg-surface-sunken",
					isError && "bg-severity-error-a1",
				),
			),
		],
		[
			...(isError
				? [
						h.span(
							[
								h.AriaHidden(true),
								h.Class("absolute inset-y-0 left-0 w-0.5 bg-severity-error"),
							],
							[],
						),
					]
				: []),
			hstack(h, { gap: "2.5" }, [
				textLink(
					h,
					{
						tone: "muted",
						isMono: true,
						onClick: Message.RequestedSeekToTimestamp({ timestamp: summary.startTime }),
						size: "xs",
						className: "w-10 shrink-0 text-left tabular-nums",
					},
					[clockAt(model, summary.startTime)],
				),
				httpSpanLabel(h, {
					spanName: summary.rootSpanName || "trace",
					spanAttributes: parseAttributes(summary.rootSpanAttributes),
					...(summary.rootSpanKind !== undefined && { spanKind: summary.rootSpanKind }),
					className: "min-w-0 flex-1",
					textClassName: cn(
						typographyClass({ size: "xs", weight: "medium", truncate: true }),
						isError ? "text-severity-error" : "text-foreground",
					),
				}),
				h.span(
					[
						h.Class(
							cn(
								"shrink-0 text-2xs tabular-nums",
								isError ? "font-semibold text-severity-error" : "text-muted-foreground",
							),
						),
					],
					[formatNetDuration(Math.round(summary.durationMs))],
				),
			]),
			hstack(h, { gap: "2", align: "center", className: "pl-12.5" }, [
				typography(h, { size: "2xs", tone: "muted", truncate: true, className: "min-w-0" }, [
					summary.rootServiceName,
					" · ",
					countLabel(summary.spanCount, "span"),
					isError ? " · error" : "",
				]),
				textLink(
					h,
					{
						href: hrefOf(
							AppRoute.Trace({
								traceId: summary.traceId,
								search: { t: summary.startTime },
							}),
						),
						tone: "inherit",
						size: "2xs",
						className: "shrink-0 text-severity-debug",
						attributes: [h.Target("_blank"), h.Rel("noreferrer")],
					},
					["open", icon(h, "ExternalLinkIcon", { className: "size-3" })],
				),
			]),
		],
	)
}

const tracesTab = (h: H, model: RailView, traceIds: ReadonlyArray<string>): Html =>
	traceIds.length === 0
		? emptyMessage(h, { prose: true }, noLinkedTraces(inlineCode(h, {}, ["@maple-dev/browser"])))
		: AsyncData.matchData(model.traceSummaries.data, {
				onEmpty: () =>
					h.div([h.Class("space-y-2 p-4")], [skeleton(h, "h-4 w-2/3"), skeleton(h, "h-4 w-1/2")]),
				onFailure: (failure) =>
					errorState(h, {
						failure,
						variant: "inline",
						title: "Couldn't load correlated traces",
						className: "px-4",
					}),
				onData: (summaries) =>
					summaries.length === 0
						? emptyMessage(h, {}, [
								"Linked traces aren't available yet, they may still be ingesting",
							])
						: dividedList(
								h,
								{ as: "ul", bordered: false, className: "min-h-0 flex-1 overflow-y-auto" },
								Arr.map(summaries, (summary) => traceListRow(h, model, summary)),
							),
			})

const railTabItem = (
	model: RailView,
	tab: RailTab,
	children: ReadonlyArray<Html | string>,
): ToggleGroup.ControlledToggleGroupItem<Message> => ({
	isPressed: model.railTab === tab,
	onClick: Message.PickedRailTab({ tab }),
	children,
})

const tabCount = (h: H, count: number): Html =>
	typography(h, { size: "3xs", tone: "muted", numeric: true }, [String(count)])

const railSlot = createLazy()

/** The right rail: Events / Traces / Session. */
export const sessionRail = (h: H, model: Model, session: ReplayDetail): Html =>
	railSlot(railView, [h, railOf(model), session])

const railView = (h: H, model: RailView, session: ReplayDetail): Html =>
	h.section(
		[
			h.Class(
				cn(
					"flex min-h-0 flex-col overflow-hidden border-border bg-card",
					"shrink-0 border-t max-lg:h-96 lg:w-84 lg:border-t-0 lg:border-l",
				),
			),
		],
		[
			hstack(h, { align: "center", className: "shrink-0 border-b border-border px-2 py-1.5" }, [
				ToggleGroup.controlledView(h, {
					label: "Rail section",
					size: "sm",
					itemClassName:
						"h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground active:text-foreground data-pressed:bg-muted data-pressed:text-foreground sm:h-7 sm:text-xs",
					items: [
						railTabItem(model, "events", ["Events"]),
						railTabItem(model, "traces", ["Traces", tabCount(h, session.traceIds.length)]),
						railTabItem(model, "session", ["Session"]),
					],
				}),
			]),
			model.railTab === "events"
				? eventsTab(h, model)
				: model.railTab === "traces"
					? tracesTab(h, model, session.traceIds)
					: sessionTab(h, model, session),
		],
	)
