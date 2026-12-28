import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatDuration } from "@maple/ui/lib/format"
import { httpStatusTone } from "@maple/ui/lib/http"
import { latencyLevel } from "@maple/ui/lib/latency-tone"
import { formatClock } from "@maple/ui/lib/replay-format"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import { TONE_FILL, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { BadgeLink } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Meter } from "@maple/views/kit/Meter"
import { Popover, PopoverPortal, PopoverTitle, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { ControlledToggleGroup, type ControlledToggleGroupItem } from "@maple/views/kit/ToggleGroup"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../../route"
import { MARKER_SOFT, MARKER_TEXT } from "../recording/replay-meta"
import { clockWindowOf, realOffsetFrom } from "./derive"
import { ReplayDetailMessage as Message } from "./messages"
import type { EventFilter, EventRow, Model, RailTab, ReplayDetail, TraceSummary } from "./model"
import { sessionTab } from "./view-session"
import { noLinkedTraces } from "./view-timeline"

// The session rail: Events, Traces and Session tabs.
// TODO(rail-virtualize): the event list renders every row; long sessions should virtualize.

type H = Html.H<Message>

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

const EVENT_LEGEND_ITEMS = [
	{ kind: "navigation", label: "Page navigation" },
	{ kind: "click", label: "Click" },
	{ kind: "network", label: "Network request" },
	{ kind: "custom", label: "Product event" },
	{ kind: "console", label: "Console message" },
	{ kind: "error", label: "Error" },
] as const satisfies ReadonlyArray<{ kind: keyof typeof EVENT_KIND_VISUALS; label: string }>

/** What the rail reads: no playhead. */
const railOf = (model: Model) => ({
	sessionId: model.sessionId,
	railTab: model.railTab,
	eventFilter: model.eventFilter,
	isEventLegendOpen: model.isEventLegendOpen,
	openEventIndex: model.openEventIndex,
	transcript: model.transcript,
	traceSummaries: model.traceSummaries,
	...clockWindowOf(model),
})
type RailView = ReturnType<typeof railOf>

/** A warehouse timestamp's clock offset in the recording, or in a session without one. */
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
	children: ReadonlyArray<View.Content<Message>>,
) =>
	Pressable(h, {
		isSelected: config.isActive,
		label: `${FILTER_LABELS[config.filter]} (${config.count})`,
		className: cn(
			"flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5",
			config.isActive
				? config.selected
				: cn(config.tone, "hover:bg-surface-sunken active:bg-surface-sunken"),
			config.count === 0 && !config.isActive && "text-muted-foreground opacity-45",
		),
	})
		.on("click", Message.PickedEventFilter({ filter: config.filter }))
		.children(children, Typography(h, { size: "3xs", numeric: true }).children(String(config.count)))

const filterBar = (h: H, model: RailView, events: ReadonlyArray<EventRow>) => {
	const countOf = (filter: EventFilter) =>
		filter === "all" ? events.length : Arr.filter(events, (ev) => ev.type === filter).length
	return HStack(h, {
		gap: "0.5",
		align: "center",
		className: "sticky top-0 z-10 shrink-0 border-b border-border bg-card px-2 py-1",
	}).children(
		filterButton(
			h,
			{
				filter: "all",
				isActive: model.eventFilter === "all",
				count: countOf("all"),
				tone: "text-muted-foreground",
				selected: "bg-muted text-foreground",
			},
			[Typography(h, { size: "2xs", weight: "medium" }).children("All")],
		),
		Arr.map(KIND_FILTERS, (filter) =>
			filterButton(
				h,
				{
					filter,
					isActive: model.eventFilter === filter,
					count: countOf(filter),
					tone: EVENT_KIND_VISUALS[filter].tone,
					selected: EVENT_KIND_VISUALS[filter].selected,
				},
				[Icon(h, EVENT_KIND_VISUALS[filter].icon, { size: 14 }).attr("aria-hidden", "true")],
			),
		),
		Popover(h, {
			key: "replay-event-legend",
			props: {
				id: "replay-event-legend",
				open: model.isEventLegendOpen,
				align: "end",
				side: "bottom",
				hoverDelayMs: 200,
			},
			onEmit: {
				RequestedOpen: () => Message.ChangedEventLegendOpen({ open: true }),
				RequestedClose: () => Message.ChangedEventLegendOpen({ open: false }),
			},
			view: (popover) =>
				HStack(h, { align: "center", className: "ml-auto" }).children(
					...PopoverWithTrigger(
						h,
						popover,
						popover.trigger(
							IconButton(
								h,
								{
									label: "What the event icons mean",
									size: "icon-xs",
									hasTooltip: false,
									variant: "ghost-muted",
									className: "size-5 sm:size-5",
									opensPopup: true,
								},
								[Icon(h, "CircleInfoIcon", { size: 14 })],
							),
						),
						PopoverPortal(h, popover, {
							hasTitle: true,
							padding: "sm",
							className: "w-52",
						}).children(
							VStack(h, { gap: "2" }).children(
								PopoverTitle(h, popover.id, "text-xs").children("Event icons"),
								VStack(h, { gap: "1.5" }).children(
									Arr.map(EVENT_LEGEND_ITEMS, (item) => {
										const visual = EVENT_KIND_VISUALS[item.kind]
										return HStack(h, { gap: "2", align: "center" }).children(
											HStack(h, {
												as: "span",
												align: "center",
												justify: "center",
												className: cn("size-4 shrink-0", visual.tone),
											}).children(
												Icon(h, visual.icon, { size: 14 }).attr(
													"aria-hidden",
													"true",
												),
											),
											Typography(h, { size: "xs", tone: "soft" }).children(item.label),
										)
									}),
								),
							),
						),
					),
				),
		}),
	)
}

const eventDetail = (h: H, ev: EventRow) => {
	const fullUrl = ev.type === "network" ? ev.netUrl : ev.url
	const props = ev.type === "custom" ? Rec.toEntries(parseAttributes(ev.attributes)) : []
	return VStack(h, { gap: "1.5", className: "px-3 pb-2.5 pl-12.5" }).children(
		fullUrl
			? [
					Typography(h, { size: "2xs", tone: "muted", className: "break-all leading-4" }).children(
						fullUrl,
					),
				]
			: [],
		ev.type === "click" && ev.targetText && ev.targetSelector
			? [
					Typography(h, { size: "2xs", tone: "muted", className: "break-all leading-4" }).children(
						ev.targetSelector,
					),
				]
			: [],
		ev.type === "console"
			? [
					Typography(h, {
						size: "2xs",
						tone: "soft",
						className: "whitespace-pre-wrap break-words leading-4",
					}).children(ev.message),
				]
			: [],
		ev.type === "error" && ev.errorStack
			? [
					Typography(h, {
						size: "2xs",
						tone: "muted",
						className: "whitespace-pre-wrap leading-4",
					}).children(Arr.join(Str.split("\n")(ev.errorStack).slice(0, 3), "\n")),
				]
			: [],
		props.length > 0
			? [
					HStack(h, {
						align: "stretch",
						wrap: true,
						as: "span",
						className: "gap-x-2 gap-y-0.5 text-2xs text-muted-foreground",
					}).children(
						Arr.map(props, ([key, value]) =>
							h.span
								.key(key)
								.children(key, "=", Typography(h, { tone: "soft" }).children(value)),
						),
					),
				]
			: [],
		ev.traceId
			? [
					BadgeLink(h, {
						variant: "meta",
						size: "xs",
						weight: "normal",
						className: "h-auto w-fit px-2 py-0.5 sm:h-auto",
						href: hrefOf(AppRoute.Trace({ traceId: ev.traceId, search: { t: ev.timestamp } })),
					}).children("Open trace"),
				]
			: [],
	)
}

const eventLine = (h: H, model: RailView, ev: EventRow, index: number, showNetworkBar: boolean) => {
	const visual = eventVisual(ev)
	const isError = ev.type === "error" || isFailedRequest(ev)
	const isOpen = model.openEventIndex === index
	return h.li
		.class(cn("relative", isError && "bg-severity-error-a1"))
		.key(`${index}`)
		.children(
			isError
				? [
						h.span
							.class("absolute inset-y-0 left-0 w-0.5 bg-severity-error")
							.attr("aria-hidden", "true"),
					]
				: [],
			Pressable(h, {
				className:
					"flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
			})
				.attrs({ "aria-expanded": isOpen ? "true" : "false", title: "Seek replay to this moment" })
				.on("click", Message.ClickedEvent({ index, timestamp: ev.timestamp }))
				.children(
					h.span
						.class("w-[30px] shrink-0 text-3xs tabular-nums text-muted-foreground")
						.children(clockAt(model, ev.timestamp)),
					h.span
						.class("grid size-4 shrink-0 place-items-center")
						.children(Icon(h, visual.icon, { size: 16, className: visual.tone })),
					HStack(h, {
						gap: "1.5",
						align: "baseline",
						shrink: true,
						grow: true,
						as: "span",
						className: "truncate",
					}).children(
						Typography(h, { truncate: true, tone: isError ? "error" : "foreground" }).children(
							visual.lead,
						),
						visual.trail
							? [
									Typography(h, {
										size: "3xs",
										tone: "muted",
										className: "shrink-0",
									}).children(visual.trail),
								]
							: [],
					),
					HStack(h, {
						gap: "1.5",
						align: "center",
						justify: "end",
						as: "span",
						className: "w-20 shrink-0 text-3xs tabular-nums",
					}).children(
						ev.type === "network"
							? [
									h.span
										.class(cn("font-semibold", statusTone(ev.netStatus)))
										.children(ev.netStatus !== 0 ? String(ev.netStatus) : "ERR"),
									Typography(h, {
										weight:
											isError || isSlowRequest(ev.netDurationMs)
												? "semibold"
												: undefined,
										tone: isError
											? "error"
											: isSlowRequest(ev.netDurationMs)
												? "warning"
												: "muted",
									}).children(formatNetDuration(ev.netDurationMs)),
								]
							: ev.type === "console" && ev.level
								? [h.span.class(visual.tone).children(ev.level)]
								: [],
					),
				),
			showNetworkBar && ev.type === "network"
				? [
						h.span.class("block px-3 pb-1.5 pl-12.5").children(
							Meter(h, {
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
						),
					]
				: [],
			isOpen ? [eventDetail(h, ev)] : [],
		)
}

const eventsTab = (h: H, model: RailView) =>
	AsyncData.matchData(model.transcript.data, {
		onEmpty: () => Skeleton(h, { className: "m-3 min-h-0 flex-1 rounded-md" }),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load session events",
				onRetry: Message.ClickedRetryDetail(),
				className: "flex-1 border-0",
			}),
		onData: (events) => {
			const filter = model.eventFilter
			const rows = filter === "all" ? events : Arr.filter(events, (ev) => ev.type === filter)
			return VStack(h, { grow: true, className: "min-h-0" }).children(
				filterBar(h, model, events),
				rows.length === 0
					? h.div
							.class(
								"grid flex-1 place-items-center p-6 text-center text-sm text-muted-foreground",
							)
							.children(
								`No ${filter === "all" ? "events" : Str.toLowerCase(FILTER_LABELS[filter])} in this session.`,
							)
					: ScrollRegion(h).children(
							DividedList(h, {
								as: "ul",
								bordered: false,
								className: "relative font-mono text-xs",
							}).children(
								Arr.map(rows, (ev, index) =>
									eventLine(h, model, ev, index, filter === "network"),
								),
							),
						),
			)
		},
	})

const traceListRow = (h: H, model: RailView, summary: TraceSummary) => {
	const isError = summary.hasError > 0
	return VStack(h, {
		as: "li",
		gap: "0.5",
		className: cn(
			"relative px-3 py-2.5 hover:bg-surface-sunken active:bg-surface-sunken",
			isError && "bg-severity-error-a1",
		),
	})
		.key(summary.traceId)
		.children(
			isError
				? [
						h.span
							.class("absolute inset-y-0 left-0 w-0.5 bg-severity-error")
							.attr("aria-hidden", "true"),
					]
				: [],
			HStack(h, { gap: "2.5" }).children(
				TextLinkButton(h, {
					tone: "muted",
					isMono: true,
					size: "xs",
					className: "w-10 shrink-0 text-left tabular-nums",
				})
					.on("click", Message.RequestedSeekToTimestamp({ timestamp: summary.startTime }))
					.children(clockAt(model, summary.startTime)),
				HttpSpanLabel(h, {
					spanName: summary.rootSpanName || "trace",
					spanAttributes: parseAttributes(summary.rootSpanAttributes),
					...Option.match(Option.fromUndefinedOr(summary.rootSpanKind), {
						onNone: () => undefined,
						onSome: (rootSpanKind) => ({ spanKind: rootSpanKind }),
					}),
					className: "min-w-0 flex-1",
					textClassName: cn(
						typographyClass({ size: "xs", weight: "medium", truncate: true }),
						isError ? "text-severity-error" : "text-foreground",
					),
				}),
				Typography(h, {
					size: "2xs",
					numeric: true,
					weight: isError ? "semibold" : undefined,
					tone: isError ? "error" : "muted",
					className: "shrink-0",
				}).children(formatNetDuration(Num.round(summary.durationMs, 0))),
			),
			HStack(h, { gap: "2", align: "center", className: "pl-12.5" }).children(
				Typography(h, { size: "2xs", tone: "muted", truncate: true, className: "min-w-0" }).children(
					summary.rootServiceName,
					" · ",
					countLabel(summary.spanCount, "span"),
					isError ? " · error" : "",
				),
				TextLink(h, {
					href: hrefOf(
						AppRoute.Trace({
							traceId: summary.traceId,
							search: { t: summary.startTime },
						}),
					),
					tone: "inherit",
					size: "2xs",
					className: "shrink-0",
					accent: "debug",
				})
					.attrs({ target: "_blank", rel: "noreferrer" })
					.children("open", Icon(h, "ExternalLinkIcon", { className: "size-3" })),
			),
		)
}

/** The linked traces the list leaves out: their spans are not in Maple (yet), or the list is full. */
const missingTraces = (h: H, count: number) =>
	count <= 0
		? []
		: [
				h.li
					.class("px-4 py-3")
					.children(
						Typography(h, { size: "xs", tone: "muted" }).children(
							`${countLabel(count, "more linked trace")} not shown.`,
						),
					),
			]

const tracesTab = (h: H, model: RailView, traceIds: ReadonlyArray<string>) =>
	traceIds.length === 0
		? EmptyMessage(h, { prose: true }).children(
				noLinkedTraces(InlineCode(h).children("@maple-dev/browser")),
			)
		: AsyncData.matchData(model.traceSummaries.data, {
				onEmpty: () =>
					h.div
						.class("space-y-2 p-4")
						.children(
							Skeleton(h, { className: "h-4 w-2/3" }),
							Skeleton(h, { className: "h-4 w-1/2" }),
						),
				onFailure: (failure) =>
					ErrorState(h, {
						failure,
						variant: "inline",
						title: "Couldn't load correlated traces",
						onRetry: Message.ClickedRetryTraces(),
						className: "px-4",
					}),
				onData: (summaries) =>
					summaries.length === 0
						? EmptyMessage(h).children(
								"Linked traces aren't available yet, they may still be ingesting",
							)
						: DividedList(h, {
								as: "ul",
								bordered: false,
								className: "min-h-0 flex-1 overflow-y-auto",
							}).children(
								...Arr.map(summaries, (summary) => traceListRow(h, model, summary)),
								...missingTraces(h, Num.subtract(traceIds.length, summaries.length)),
							),
			})

const railTabItem = (
	model: RailView,
	tab: RailTab,
	children: ReadonlyArray<View.Content<Message> | string>,
): ControlledToggleGroupItem<Message> => ({
	isPressed: model.railTab === tab,
	onClick: Message.PickedRailTab({ tab }),
	children,
})

/** How many traces the tab lists once they are read; until then, how many the session linked. */
const traceCountOf = (model: RailView, session: ReplayDetail): number =>
	Option.match(AsyncData.getData(model.traceSummaries.data), {
		onNone: () => session.traceIds.length,
		onSome: (summaries) => summaries.length,
	})

const tabCount = (h: H, count: number) =>
	Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(String(count))

/** The right rail: Events / Traces / Session. */
export const sessionRail = (h: H, model: Model, session: ReplayDetail) => railView(h, railOf(model), session)

const railView = (h: H, model: RailView, session: ReplayDetail) =>
	VStack(h, {
		as: "section",
		className: cn(
			"min-h-0 overflow-hidden border-border bg-card",
			"shrink-0 border-t max-lg:h-[min(36dvh,24rem)] lg:w-84 lg:border-t-0 lg:border-l",
		),
	}).children(
		HStack(h, { align: "center", className: "shrink-0 border-b border-border px-2 py-1.5" }).children(
			ControlledToggleGroup(h, {
				label: "Rail section",
				size: "sm",
				itemClassName:
					"h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground active:text-foreground data-pressed:bg-muted data-pressed:text-foreground sm:h-7 sm:text-xs",
				items: [
					railTabItem(model, "events", ["Events"]),
					railTabItem(model, "traces", ["Traces", tabCount(h, traceCountOf(model, session))]),
					railTabItem(model, "session", ["Session"]),
				],
			}),
		),
		model.railTab === "events"
			? eventsTab(h, model)
			: model.railTab === "traces"
				? tracesTab(h, model, session.traceIds)
				: sessionTab(h, model, session),
	)
