/**
 * One trace: the anatomy strip, the error callout, product events, the Waterfall / Timeline / Flow
 * tabs and the selected span's panel. The route page frames it as `/traces/$traceId`; the list's
 * peek sheet frames it with its own header. The owner keeps the selection and the view in its
 * URL: the trace asks for changes (`SelectedSpan`, `ChangedView`) and follows `spanId` and `view`.
 */
import { Command, Mount, UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { SpanId, TraceId } from "@maple/domain"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { countLabel } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AttributeSource } from "@maple/views/kit/attributes/AttributesPanelMessage"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { TraceFlow, TraceFlowEvents } from "@maple/views/kit/flow/TraceFlow"
import { HoverCard, HoverCardPortal } from "@maple/views/kit/HoverCard"
import { Pressable } from "@maple/views/kit/Pressable"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { LogRecord } from "@maple/views/kit/logs/log-row-view"
import { PageTitle } from "@maple/views/kit/PageLayout"
import {
	init as initSplit,
	Message as SplitMessage,
	Model as SplitModel,
	Resizable,
	update as updateSplit,
} from "@maple/views/kit/Resizable"
import { Skeleton, SkeletonList, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { TraceIdBadge } from "@maple/views/kit/TraceBadges"
import { SpanPanel, SpanPanelEvents } from "@maple/views/kit/traces/SpanPanel"
import { LOG_LIMIT } from "@maple/views/kit/traces/SpanQueries"
import { Timeline, TimelineEvents } from "@maple/views/kit/traces/Timeline"
import { MissingSpanNotice, TraceTruncationNotice } from "@maple/views/kit/traces/TraceTruncationNotice"
import { Waterfall, WaterfallEvents } from "@maple/views/kit/traces/Waterfall"
import { addLogAttributeFilter } from "@maple/views/lib/log-attribute-filters"
import { LogSheet, LogSheetEvents } from "@maple/views/logs/sheet/LogSheet"
import { findSpanById } from "@maple/views/service-map/trace-flow/flow-graph"
import { hasLoadedSpan } from "@maple/views/traces/trace-coverage"
import type { SpanEvents, SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, Effect, Option, Queue, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isDialogOpen, isEditableTarget } from "@maple/ui/lib/keyboard"
import { Subscription } from "effect/ui"
import { docsUrl } from "../../kit/docs"
import { getActiveInfraCorrelations } from "../../kit/infra-correlation/correlations"
import { Navigate, ShowToast, toast } from "../../app-requests"
import { DashboardPage } from "../../kit/DashboardPage"
import { AppRoute, hrefOf } from "../../route"
import { InfraCorrelationPanelNoDeps } from "../../kit/InfraCorrelationPanel"
import { SheetDetailHeader } from "../../kit/SheetDetailHeader"
import {
	ReadSpanHierarchy,
	ReadSpanLog,
	ReadTraceClock,
	ReadTraceLogsCount,
	ReadTraceProductEvents,
	ReadTraceReplay,
	ReadTraceSpanEvents,
	RefreshTraces,
	type CorrelationArgs,
	type ProductEvent,
} from "../../queries/traces"
import { CommitCardBody, CommitCardBodyEvents } from "../../kit/CommitCard"
import { isResolvableSha } from "../../kit/commit-card"
import { hasInfraCorrelations, logsHref } from "../logs/list-search"
import { LOG_PAGE_PATH, logTraceHref } from "../logs/log-links"
import { copiedToast } from "../logs/toasts"
import {
	AnatomyStrip,
	DetailLoading,
	ErrorCallout,
	type LoadedTrace,
	LogsLink,
	ProductEvents,
	ReplayLink,
	selectTrace,
	TitleContent,
	TraceNotFound,
	traceErrors,
} from "./trace-parts"
import {
	attributeFilterUrl,
	listWindowOf,
	backToTracesHref,
	decodeTraceId,
	replayWindow,
	snappedCorrelationWindow,
	TraceView as TraceViewName,
} from "./trace-route"
import { successValueOf as valueOf } from "../../queries/result"

export const TraceViewProps = Schema.Struct({
	traceId: Schema.String,
	/** The trace's time, which keys the hierarchy read. */
	t: Schema.optional(Schema.String),
	spanId: Schema.optional(Schema.String),
	view: TraceViewName,
	/** Inside the list's peek sheet: no span or product events are read, and the sheet frames it. */
	isPeek: Schema.Boolean,
	/** The peek sheet's dialog id, which names its title and description. */
	dialogId: Schema.String,
	/** The list filters riding on the URL, for the way back to `/traces`. */
	listQuery: Schema.String,
	orgId: Schema.String,
	pinnedNamespace: Schema.optional(Schema.NullOr(Schema.String)),
	timeZone: Schema.String,
	isMobile: Schema.Boolean,
})
export type TraceViewProps = typeof TraceViewProps.Type

export const TraceViewModel = Schema.Struct({
	/** The timeline's colour-by: it outlives the timeline when the tab changes. */
	colorBy: Schema.String,
	/** The trace pane and, with a span selected, the span panel beside it. */
	split: SplitModel,
	/** The split group's content width, which its pixel-sized panels are laid out against. */
	splitWidth: Schema.NullOr(Schema.Number),
	/** Incremented when a clicked log is no longer readable, so the panel refetches past cache. */
	spanLogsRefreshVersion: Schema.Number,
	/** The log sheet's log, kept while it animates out; one opening of it is a session. */
	sheetLog: Schema.NullOr(LogRecord),
	isSheetOpen: Schema.Boolean,
	sheetSession: Schema.Number,
	/** The span the sheet opened from: moving to another span closes it. */
	sheetSpanId: Schema.NullOr(Schema.String),
})
export type TraceViewModel = typeof TraceViewModel.Type

const SpanAttributeScope = Schema.Literals(["span", "resource"])

export const TraceViewMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedCopyTraceId: {},
	ClickedCopyCommitSha: { sha: Schema.String },
	CompletedCopyCommitSha: { isOk: Schema.Boolean },
	CompletedCopyTraceId: { isOk: Schema.Boolean },
	SelectedTab: { value: Schema.String },
	ChangedSplit: { message: SplitMessage },
	MeasuredSplitWidth: { width: Schema.Number },
	/** A span picked anywhere on the page; `null` closes the panel. */
	PickedSpan: { spanId: Schema.NullOr(Schema.String) },
	ChangedColorBy: { colorBy: Schema.String },
	/** A Logs-tab row was clicked: read its full record and open the log sheet. */
	RequestedLog: { key: Schema.String },
	ReadSpanLog: { log: Schema.NullOr(LogRecord) },
	RequestedCloseLogSheet: {},
	SelectedLogSheetLog: { log: LogRecord },
	CopiedInLogSheet: { label: Schema.UndefinedOr(Schema.String), isOk: Schema.Boolean },
	ChoseLogSheetAttributeFilter: {
		source: AttributeSource,
		key: Schema.String,
		value: Schema.String,
		negated: Schema.Boolean,
	},
	/** A span link was opened; a span of another trace opens that trace's page. */
	RequestedLinkedSpan: { traceId: Schema.String, spanId: Schema.String },
	RequestedAttributeFilter: {
		scope: SpanAttributeScope,
		key: Schema.String,
		value: Schema.String,
		isExclude: Schema.Boolean,
	},
})
export type TraceViewMessage = typeof TraceViewMessage.Type

export const TraceViewEvents = UiSchema.TaggedEnum({
	/** The owner writes the selection (`null`: none) to its URL. */
	SelectedSpan: { spanId: Schema.NullOr(Schema.String) },
	ChangedView: { view: TraceViewName },
})
export type TraceViewEvents = typeof TraceViewEvents.Type

const CopyTraceId = Command.make("CopyTraceId", { args: { traceId: Schema.String } }, ({ traceId }) =>
	Effect.map(writeClipboard(traceId), (isOk) => TraceViewMessage.CompletedCopyTraceId({ isOk })),
)

export const CopyTraceCommitSha = Command.make(
	"CopyTraceCommitSha",
	{ args: { sha: Schema.String } },
	({ sha }) => Effect.map(writeClipboard(sha), (isOk) => TraceViewMessage.CompletedCopyCommitSha({ isOk })),
)

/** Escape anywhere but a field closes the span panel; an open dialog or sheet keeps its own Escape. */
const escapes: Stream.Stream<TraceViewMessage> = Stream.callback<TraceViewMessage>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const onKeyDown = (event: KeyboardEvent) => {
				if (event.key !== "Escape" || isEditableTarget(event.target) || isDialogOpen()) return
				Queue.offerUnsafe(queue, TraceViewMessage.PickedSpan({ spanId: null }))
			}
			document.addEventListener("keydown", onKeyDown)
			return onKeyDown
		}),
		(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown)),
	),
)

// The trace / span-panel split. Its sizes are the bare numbers react-resizable-panels 4 read as
// pixels: `defaultSize` 60 and 40. Its layout is those pixels as percents of the group's width,
// scaled to sum to 100, each rounded to 3 decimals.
const round3 = (value: number): number => Number.parseFloat(value.toFixed(3))
const DEFAULT_PX = [60, 40] as const
const HANDLE_PX = 1

/** The group's layout for one or two panels, given the group's content width. */
export const splitLayout = (panelCount: number, groupWidth: number | null): ReadonlyArray<number> => {
	if (panelCount < 2) return [100]
	if (groupWidth === null) return [60, 40]
	const available = Num.subtract(groupWidth, HANDLE_PX)
	const defaults = Arr.map(DEFAULT_PX, (px) => round3(Num.multiply(Num.divideUnsafe(px, available), 100)))
	const sum = Arr.reduce(defaults, 0, (total, size) => Num.sum(total, size))
	return Arr.map(defaults, (size) => round3(Num.multiply(Num.divideUnsafe(100, sum), size)))
}

/** Reports the split group's content width whenever it changes. */
export const MeasureSplit = Mount.makeStream("MeasureTraceSplit", {}, (element: HTMLElement) =>
	Stream.callback<number>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const state = { width: -1 }
				const report = () => {
					const group = element.querySelector<HTMLElement>("[data-slot='resizable-panel-group']")
					const width = group?.clientWidth ?? -1
					if (width <= 0 || width === state.width) return
					state.width = width
					Queue.offerUnsafe(queue, width)
				}
				const observer = new ResizeObserver(report)
				observer.observe(element)
				report()
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>
type HierarchyResult = Read<TraceData>

/** What the trace reads, by query name. */
export type TraceViewQueries = Readonly<{
	clock: AsyncResult.AsyncResult<number>
	hierarchy: HierarchyResult
	spanEvents: Read<SpanEvents>
	logsCount: Read<number>
	productEvents: Read<ReadonlyArray<ProductEvent>>
	replay: Read<string | null>
}>
type Queries = TraceViewQueries

const TraceViewDef = Html.component({
	name: "TraceView",
	props: TraceViewProps,
	model: TraceViewModel,
	message: TraceViewMessage,
	events: TraceViewEvents,
	queries: {
		clock: { query: ReadTraceClock, args: ({ props }) => ({ traceId: props.traceId }) },
		hierarchy: {
			query: ReadSpanHierarchy,
			args: ({ props }) =>
				Option.getOrUndefined(
					Option.map(decodeTraceId(props.traceId), (traceId) => ({
						orgId: props.orgId,
						traceId,
						timestamp: props.t,
					})),
				),
		},
		spanEvents: {
			query: ReadTraceSpanEvents,
			args: ({ props, queries }) =>
				Option.getOrUndefined(
					Option.flatMap(loadedOf(queries.hierarchy), (trace) =>
						props.isPeek || trace.rootSpan === undefined
							? Option.none()
							: Option.some({
									orgId: props.orgId,
									traceId: trace.data.traceId,
									traceStartTime: trace.traceStartTime,
									totalDurationMs: trace.data.totalDurationMs,
								}),
					),
				),
		},
		logsCount: {
			query: ReadTraceLogsCount,
			args: ({ props, queries }) => correlationArgs(props, queries.hierarchy),
		},
		productEvents: {
			query: ReadTraceProductEvents,
			args: ({ props, queries }) =>
				props.isPeek ? undefined : correlationArgs(props, queries.hierarchy),
		},
		replay: {
			query: ReadTraceReplay,
			args: ({ props, queries }) => replayArgs(props, queries.hierarchy),
		},
	},
})

type H = Html.H<TraceViewMessage>

function loadedOf(hierarchy: HierarchyResult): Option.Option<LoadedTrace> {
	return AsyncResult.isSuccess(hierarchy) ? selectTrace(hierarchy.value) : Option.none()
}

function correlationArgs(props: TraceViewProps, hierarchy: HierarchyResult): CorrelationArgs | undefined {
	return Option.getOrUndefined(
		Option.flatMap(loadedOf(hierarchy), (trace) =>
			trace.rootSpan === undefined
				? Option.none()
				: Option.map(
						snappedCorrelationWindow(trace.traceStartTime, trace.data.totalDurationMs),
						({ startTime, endTime }) => ({
							orgId: props.orgId,
							traceId: trace.data.traceId,
							startTime,
							endTime,
						}),
					),
		),
	)
}

/**
 * The URL's time places the window without the trace, until a loaded trace turns out to run past
 * it. A link without a time waits for the trace.
 */
function replayArgs(props: TraceViewProps, hierarchy: HierarchyResult): CorrelationArgs | undefined {
	const linked = Option.flatMap(Option.fromUndefinedOr(props.t), (time) => replayWindow(time, 0))
	const loaded = Option.flatMap(loadedOf(hierarchy), (trace) =>
		replayWindow(trace.traceStartTime, trace.data.totalDurationMs),
	)
	const window = Option.orElse(
		Option.filter(loaded, (own) => !Option.exists(linked, (link) => link.endTime >= own.endTime)),
		() => linked,
	)
	return Option.getOrUndefined(
		Option.zipWith(decodeTraceId(props.traceId), window, (traceId, { startTime, endTime }) => ({
			orgId: props.orgId,
			traceId,
			startTime,
			endTime,
		})),
	)
}

const isLoadedSpan = (hierarchy: HierarchyResult, spanId: string): boolean =>
	Option.exists(loadedOf(hierarchy), (trace) => hasLoadedSpan(trace.data.rootSpans, spanId))

const spanNotLoadedToast = () =>
	toast(
		"error",
		"That span is not loaded",
		"It belongs to this trace, but is not among the spans this view loaded.",
	)

const selectedSpanOf = (props: TraceViewProps, trace: LoadedTrace): SpanNodeData | undefined =>
	props.spanId === undefined || props.spanId === ""
		? undefined
		: findSpanById(trace.data.rootSpans, props.spanId)

/** The window a list opened from this trace shows (`listWindowOf`). */
const shownWindowOf = (props: TraceViewProps, trace: Option.Option<LoadedTrace>, nowMs: number | null) =>
	listWindowOf(
		props.listQuery,
		Option.match(trace, { onNone: () => "", onSome: ({ traceStartTime }) => traceStartTime }),
		nowMs ?? 0,
	)

const servicesCache = new WeakMap<TraceData["spans"], ReadonlyArray<string>>()

/** The trace's services in first-seen order, listed once per trace. */
const servicesOf = (spans: TraceData["spans"]): ReadonlyArray<string> => {
	const cached = servicesCache.get(spans)
	if (cached !== undefined) return cached
	const services = [...new Set(Arr.map(spans, (span) => span.serviceName))]
	servicesCache.set(spans, services)
	return services
}

const TAB_VALUES: ReadonlyArray<string> = ["waterfall", "timeline", "flow"]

const TAB_ICON = new Map<string, IconName>([
	["waterfall", "MenuIcon"],
	["timeline", "FireIcon"],
	["flow", "NetworkNodesIcon"],
])

const picked = (spanId: string | null) => TraceViewMessage.PickedSpan({ spanId })

const TabPanel = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	queries: Queries,
	trace: LoadedTrace,
	value: string,
) => {
	if (value !== props.view) return undefined
	const selectedSpanId = selectedSpanOf(props, trace)?.spanId ?? null
	if (value === "timeline")
		return [
			Timeline(h, {
				key: "trace-timeline",
				props: {
					trace: trace.data,
					traceStartTime: trace.traceStartTime,
					selectedSpanId,
					colorBy: model.colorBy,
					spanEvents: valueOf(queries.spanEvents),
					idPrefix: "trace-timeline",
				},
				onEmit: (event) =>
					TimelineEvents.match(event, {
						SelectedSpan: ({ spanId }) => picked(spanId),
						ChangedColorBy: ({ colorBy }) => TraceViewMessage.ChangedColorBy({ colorBy }),
					}),
			}),
		]
	if (value === "waterfall")
		return [
			Waterfall(h, {
				key: "trace-waterfall",
				props: {
					rootSpans: trace.data.rootSpans,
					totalDurationMs: trace.data.totalDurationMs,
					traceStartTime: trace.traceStartTime,
					selectedSpanId,
					hasSearch: true,
				},
				onEmit: (event) =>
					WaterfallEvents.match(event, { SelectedSpan: ({ spanId }) => picked(spanId) }),
			}),
		]
	return [
		TraceFlow(h, {
			key: "trace-flow",
			props: {
				rootSpans: trace.data.rootSpans,
				totalDurationMs: trace.data.totalDurationMs,
				services: servicesOf(trace.data.spans),
				selectedSpanId,
			},
			onEmit: (event) => TraceFlowEvents.match(event, { SelectedSpan: ({ spanId }) => picked(spanId) }),
		}),
	]
}

const TraceViewTabs = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	queries: Queries,
	trace: LoadedTrace,
) =>
	TabsView(h, {
		key: "trace-view-tabs",
		idBase: 23,
		values: TAB_VALUES,
		selected: props.view,
		variant: "underline",
		labels: ["Waterfall", "Timeline", "Flow"],
		className: vstackClass({ className: "h-full" }),
		listClassName: "shrink-0",
		panelClassName: "flex-1 min-h-0",
		tabContent: (value, label) => [Icon(h, TAB_ICON.get(value) ?? "MenuIcon", { size: 14 }), label],
		panel: (value) => TabPanel(h, model, props, queries, trace, value),
		// The timeline's rows are a tree with its own tab stop.
		isPanelTabStop: (value) => value !== "timeline",
		onSelect: (value) => TraceViewMessage.SelectedTab({ value }),
	})

/** The selected span's panel, keyed by span: another span mounts a fresh panel. */
const SpanPanelOf = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	trace: LoadedTrace,
	span: SpanNodeData,
) => {
	const hasInfra = getActiveInfraCorrelations({ ...span.resourceAttributes }).length > 0
	return SpanPanel(h, {
		key: `${props.isPeek ? "peek-span-panel" : "span-panel"}:${span.spanId}`,
		props: {
			span,
			traceStartTime: trace.traceStartTime,
			totalDurationMs: trace.data.totalDurationMs,
			timeZone: props.timeZone,
			canFilterAttributes: true,
			logsDocsHref: docsUrl("logs"),
			hasInfrastructureTab: hasInfra,
			refreshKey: model.spanLogsRefreshVersion === 0 ? undefined : String(model.spanLogsRefreshVersion),
		},
		onEmit: (event) =>
			SpanPanelEvents.match(event, {
				RequestedClose: () => picked(null),
				RequestedSpan: ({ spanId }) => picked(spanId),
				RequestedLog: ({ key }) => TraceViewMessage.RequestedLog({ key }),
				RequestedLinkedSpan: (link) => TraceViewMessage.RequestedLinkedSpan(link),
				RequestedAttributeFilter: (filter) => TraceViewMessage.RequestedAttributeFilter(filter),
			}),
		slots: {
			infrastructure: InfraCorrelationPanelNoDeps(h, {
				key: `span-${span.spanId}-infra-panel`,
				props: {
					orgId: props.orgId,
					resourceAttributes: { ...span.resourceAttributes },
					anchor: span.startTime,
					spanDurationMs: span.durationMs,
					timeZone: props.timeZone,
				},
			}),
		},
	})
}

const isLogSheetOpen = (model: TraceViewModel, props: TraceViewProps): boolean =>
	model.isSheetOpen && model.sheetSpanId === (props.spanId ?? null)

const SpanLogSheet = (h: H, model: TraceViewModel, props: TraceViewProps) => {
	const id = props.isPeek ? "peek-span-log-sheet" : "span-log-sheet"
	const log = model.sheetLog
	return LogSheet(h, {
		key: id,
		props: {
			id,
			log,
			open: isLogSheetOpen(model, props),
			isPage: false,
			session: String(model.sheetSession),
			scope: props.orgId,
			pinnedNamespace: props.pinnedNamespace ?? null,
			hasInfra: log !== null && hasInfraCorrelations(log),
			timeZone: props.timeZone,
			canFilter: true,
			logPagePath: LOG_PAGE_PATH,
			traceHref: logTraceHref,
		},
		onEmit: (event) =>
			LogSheetEvents.match(event, {
				RequestedClose: () => TraceViewMessage.RequestedCloseLogSheet(),
				Copied: ({ label, isOk }) => TraceViewMessage.CopiedInLogSheet({ label, isOk }),
				ChoseAttributeFilter: (filter) => TraceViewMessage.ChoseLogSheetAttributeFilter(filter),
				SelectedLog: ({ log: pickedLog }) => TraceViewMessage.SelectedLogSheetLog({ log: pickedLog }),
			}),
		slots: {
			infrastructure: InfraCorrelationPanelNoDeps(h, {
				key: `${id}-infra-${model.sheetSession}-${log?.timestamp ?? ""}`,
				props: {
					orgId: props.orgId,
					resourceAttributes: { ...log?.resourceAttributes },
					anchor: log?.timestamp ?? "",
					spanDurationMs: 0,
					timeZone: props.timeZone,
				},
			}),
		},
	})
}

/** The split as it shows: a panel joining or leaving lays it out from the default sizes again. */
const splitOf = (model: TraceViewModel, panelCount: number): SplitModel => {
	const layout = splitLayout(panelCount, model.splitWidth)
	return model.split.layout.length === layout.length ? model.split : { ...model.split, layout }
}

const SplitView = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	queries: Queries,
	trace: LoadedTrace,
	selected: SpanNodeData | undefined,
	className: string,
) =>
	Resizable(
		h,
		{
			model: splitOf(model, selected === undefined ? 1 : 2),
			onMessage: (message) => TraceViewMessage.ChangedSplit({ message }),
			withHandle: [true],
			className,
		},
		[
			[TraceViewTabs(h, model, props, queries, trace)],
			...(selected === undefined ? [] : [[SpanPanelOf(h, model, props, trace, selected)]]),
		],
	)

/** Below `md` the trace takes the full width and the span floats over it in a bottom sheet. */
const MobileSplit = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	queries: Queries,
	trace: LoadedTrace,
	selected: SpanNodeData | undefined,
) => [
	h.div
		.class("flex-1 min-h-0 rounded-md border overflow-hidden")
		.children(TraceViewTabs(h, model, props, queries, trace)),
	Dialog(h, {
		key: "trace-span-sheet",
		props: { id: "trace-span-sheet", kind: "sheet", open: selected !== undefined, hasTrigger: false },
		onEmit: { RequestedClose: () => picked(null), RequestedOpen: () => undefined },
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: "h-[80svh] p-0",
				side: "bottom",
				showCloseButton: false,
				hasDescription: true,
			})?.children(
				DialogHeader(h, "sheet", "sr-only").children(
					DialogTitle(h, "sheet", "trace-span-sheet").children("Span details"),
					DialogDescription(h, "sheet", "trace-span-sheet").children(
						"Details for the selected span.",
					),
				),
				selected === undefined ? null : SpanPanelOf(h, model, props, trace, selected),
			) ?? View.text(""),
	}),
]

/** The root's commit: a click copies the SHA, and one a repository can hold opens its commit card. */
const CommitSha = (h: H, props: TraceViewProps, queries: Queries, sha: string) => {
	const button = Pressable(h, {
		className:
			"cursor-pointer font-mono text-xs text-muted-foreground hover:text-foreground active:text-foreground",
		label: `Copy commit SHA ${shortId(sha, "sha")}`,
	}).on("click", TraceViewMessage.ClickedCopyCommitSha({ sha }))
	if (!isResolvableSha(sha)) return button.children(shortId(sha, "sha"))
	const id = props.isPeek ? "trace-peek-commit-card" : "trace-commit-card"
	return HoverCard(h, {
		key: id,
		props: { id, openDelayMs: 200, side: "bottom", align: "start", sideOffset: 6 },
		view: (card) =>
			HStack(h, { as: "span", inline: true }).children(
				card.trigger(button).children(shortId(sha, "sha")),
				HoverCardPortal(h, card, "w-80 p-0")?.children(
					CommitCardBody(h, {
						key: sha,
						props: {
							orgId: props.orgId,
							sha,
							nowMs: valueOf(queries.clock) ?? 0,
							timeZone: props.timeZone,
						},
						onEmit: (event) =>
							CommitCardBodyEvents.match(event, {
								ClickedCopySha: ({ sha: copied }) =>
									TraceViewMessage.ClickedCopyCommitSha({ sha: copied }),
							}),
					}),
				),
			),
	})
}

const Body = (h: H, model: TraceViewModel, props: TraceViewProps, queries: Queries, trace: LoadedTrace) => {
	const selected = selectedSpanOf(props, trace)
	const errors = traceErrors(trace.data.rootSpans)
	return VStack(h, { grow: true, className: "gap-y-3 min-h-0" })
		.onMount(MeasureSplit().pipe(Mount.map((width) => TraceViewMessage.MeasuredSplitWidth({ width }))))
		.children(
			AnatomyStrip(h, {
				trace,
				hasError: errors.spans.length > 0,
				timeZone: props.timeZone,
				nowMs: valueOf(queries.clock) ?? 0,
				onCopyTraceId: TraceViewMessage.ClickedCopyTraceId(),
				commit: (sha) => CommitSha(h, props, queries, sha),
			}),
			TraceTruncationNotice(h, trace.data, "shrink-0"),
			MissingSpanNotice(h, trace.data, props.spanId, "shrink-0"),
			ErrorCallout(h, errors, selected?.spanId, picked),
			ProductEvents(h, valueOf(queries.productEvents) ?? [], picked),
			props.isMobile
				? MobileSplit(h, model, props, queries, trace, selected)
				: SplitView(
						h,
						model,
						props,
						queries,
						trace,
						selected,
						"flex-1 min-h-0 rounded-md border overflow-hidden",
					),
		)
}

const LoadFailed = (h: H, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		title: "Couldn't load trace details",
		onRetry: TraceViewMessage.ClickedRetry(),
	})

const PageBody = (h: H, model: TraceViewModel, props: TraceViewProps, queries: Queries) => {
	const backHref = backToTracesHref(props.listQuery)
	if (Option.isNone(decodeTraceId(props.traceId)))
		return TraceNotFound(h, props.traceId, backHref, {
			title: "Trace not found",
			description: "This is not a valid trace ID. Check that the link was copied in full.",
		})
	return AsyncResult.matchWithError(queries.hierarchy, {
		onInitial: () => DetailLoading(h),
		onError: (failure) => LoadFailed(h, failure),
		onDefect: (defect) => LoadFailed(h, toLoadFailure(defect)),
		onSuccess: ({ value }) =>
			Option.match(selectTrace(value), {
				onNone: () =>
					TraceNotFound(h, props.traceId, backHref, {
						title: "Trace not found",
						description:
							"This trace could not be found. It may have expired or not been ingested yet.",
						hasRetentionLink: true,
					}),
				onSome: (trace) =>
					trace.rootSpan === undefined
						? TraceNotFound(h, props.traceId, backHref, {
								title: "Root span missing",
								description:
									"This trace contains spans but the root span was not found. It may not have been ingested yet or could have been dropped during sampling.",
							})
						: Body(h, model, props, queries, trace),
			}),
	})
}

const HeaderActions = (h: H, props: TraceViewProps, queries: Queries, trace: LoadedTrace) =>
	trace.rootSpan === undefined
		? undefined
		: HStack(h, { gap: "2", wrap: true }).children(
				LogsLink(h, props.traceId, trace, valueOf(queries.logsCount)),
				ReplayLink(h, valueOf(queries.replay), trace.traceStartTime),
			)

/** The route page: the dashboard frame around the trace. */
const RouteView = (h: H, model: TraceViewModel, props: TraceViewProps, queries: Queries) => {
	const trace = Option.getOrUndefined(loadedOf(queries.hierarchy))
	const isFailed = AsyncResult.isFailure(queries.hierarchy)
	return DashboardPage(
		h,
		{
			width: "full",
			// A failed load still gets a header naming the trace, so the error sits under a title.
			titleContent:
				trace !== undefined
					? TitleContent(h, trace)
					: isFailed
						? PageTitle(h, { title: props.traceId, leading: "row" }).children("Trace")
						: undefined,
			actions:
				trace !== undefined
					? HeaderActions(h, props, queries, trace)
					: isFailed
						? TraceIdBadge(h, props.traceId, {
								size: "sm",
								className: "max-w-[260px]",
								onCopy: TraceViewMessage.ClickedCopyTraceId(),
							})
						: undefined,
		},
		[PageBody(h, model, props, queries)],
	)
}

// --- the peek ------------------------------------------------------------------------------------

const PeekLoadingRow = (h: H) =>
	HStack(h, { gap: "2", align: "center", className: "border-b p-3 last:border-0" }).children(
		Skeleton(h, { className: "size-4" }),
		Skeleton(h, { className: "h-4 w-20" }),
		Skeleton(h, { className: "h-4 flex-1" }),
		Skeleton(h, { className: "h-2 w-32" }),
	)

const PeekLoading = (h: H, props: TraceViewProps) => [
	SheetDetailHeader(h, {
		dialogId: props.dialogId,
		kind: "Trace",
		title: [shortId(props.traceId, "trace")],
		description: "Loading trace details",
	}),
	h.div.class("flex-1 space-y-3 overflow-hidden p-4").children(
		SkeletonMeter(h),
		SkeletonList(h, {
			rows: 6,
			className: "gap-0 rounded-md border",
			renderRow: () => PeekLoadingRow(h),
		}),
	),
]

/** No root span (or no spans at all): a plain header and the id. */
const PeekMissing = (h: H, props: TraceViewProps, spanCount: number) => [
	DialogHeader(h, "sheet", "pr-14").children(
		DialogTitle(h, "sheet", props.dialogId, "font-mono text-title").children(
			shortId(props.traceId, "trace"),
		),
		DialogDescription(h, "sheet", props.dialogId).children(
			spanCount === 0
				? "This trace could not be found. It may have expired or not been ingested yet."
				: `Found ${countLabel(spanCount, "span")}, but the root span is missing.`,
		),
	),
	VStack(h, { align: "center", justify: "center", grow: true, className: "p-8" }).children(
		TraceIdBadge(h, props.traceId),
	),
]

const PeekLoaded = (
	h: H,
	model: TraceViewModel,
	props: TraceViewProps,
	queries: Queries,
	trace: LoadedTrace,
	root: SpanNodeData,
	isWaiting: boolean,
) => {
	const selected = selectedSpanOf(props, trace)
	const errors = traceErrors(trace.data.rootSpans)
	return [
		VStack(h, { grow: true, className: cn("min-h-0", refreshingClass(isWaiting)) })
			.attrs({ "aria-busy": isWaiting ? "true" : undefined })
			.children(
				SheetDetailHeader(h, {
					dialogId: props.dialogId,
					kind: "Trace",
					mono: false,
					title: [
						HttpSpanLabel(h, {
							spanName: root.spanName,
							spanAttributes: root.spanAttributes,
							spanKind: root.spanKind,
							className: "gap-3",
						}),
					],
					description: `Spans and timing for trace ${trace.data.traceId}`,
					meta: Arr.filter(
						[
							TraceIdBadge(h, trace.data.traceId, {
								size: "sm",
								className: "max-w-[260px]",
								onCopy: TraceViewMessage.ClickedCopyTraceId(),
							}),
							LogsLink(h, props.traceId, trace, valueOf(queries.logsCount)),
							ReplayLink(h, valueOf(queries.replay), trace.traceStartTime),
						],
						(link) => link !== null,
					),
				}),
				VStack(h, { gap: "3", grow: true, className: "min-h-0 px-4 pb-4" }).children(
					AnatomyStrip(h, {
						trace,
						hasError: errors.spans.length > 0,
						timeZone: props.timeZone,
						nowMs: valueOf(queries.clock) ?? 0,
						onCopyTraceId: TraceViewMessage.ClickedCopyTraceId(),
						commit: (sha) => CommitSha(h, props, queries, sha),
					}),
					TraceTruncationNotice(h, trace.data, "shrink-0"),
					MissingSpanNotice(h, trace.data, props.spanId, "shrink-0"),
					ErrorCallout(h, errors, selected?.spanId, picked),
					SplitView(
						h,
						model,
						props,
						queries,
						trace,
						selected,
						"min-h-0 flex-1 overflow-hidden rounded-md border",
					),
				),
			),
	]
}

const PeekFailed = (h: H, props: TraceViewProps, failure: LoadFailure) => [
	SheetDetailHeader(h, {
		dialogId: props.dialogId,
		kind: "Trace",
		title: [shortId(props.traceId, "trace")],
		description: "Couldn't load trace",
	}),
	h.div.class("flex-1 overflow-auto p-4").children(LoadFailed(h, failure)),
]

/** The trace inside the list's peek sheet; the sheet, its footer and the keys are the list's. */
const PeekView = (h: H, model: TraceViewModel, props: TraceViewProps, queries: Queries) =>
	h.div.class("contents").children(
		AsyncResult.matchWithError(queries.hierarchy, {
			onInitial: () => PeekLoading(h, props),
			onDefect: (defect) => PeekFailed(h, props, toLoadFailure(defect)),
			onError: (failure) => PeekFailed(h, props, failure),
			onSuccess: ({ value, waiting }) =>
				Option.match(selectTrace(value), {
					onNone: () => PeekMissing(h, props, value.spans.length),
					onSome: (trace) =>
						trace.rootSpan === undefined
							? PeekMissing(h, props, trace.data.spans.length)
							: PeekLoaded(h, model, props, queries, trace, trace.rootSpan, waiting),
				}),
		}),
	)

/** The trace for a Model, props and reads: the route page or the peek's body. */
export const TraceViewBody = (h: H, model: TraceViewModel, props: TraceViewProps, queries: Queries) =>
	h.div
		.class("contents")
		.children(
			props.isPeek ? PeekView(h, model, props, queries) : RouteView(h, model, props, queries),
			model.sheetLog !== null && SpanLogSheet(h, model, props),
		)

const DEFAULT_COLOR_BY = "service"

const decodeSpanId = Schema.decodeUnknownOption(SpanId)
const decodeSpanTraceId = Schema.decodeUnknownOption(TraceId)

export const initialTraceViewModel = (isPeek: boolean): TraceViewModel => ({
	colorBy: DEFAULT_COLOR_BY,
	split: isPeek
		? initSplit("trace-peek-split", "vertical", [100])
		: initSplit("trace-split", "horizontal", [100]),
	splitWidth: null,
	spanLogsRefreshVersion: 0,
	sheetLog: null,
	isSheetOpen: false,
	sheetSession: 0,
	sheetSpanId: null,
})

const isTraceView = (value: string): value is TraceViewName => Arr.contains(TAB_VALUES, value)

export const TraceViewComponent = TraceViewDef.make({
	init: ($) => initialTraceViewModel($.props.isPeek),
	update: {
		ClickedRetry: ($) => $.run(RefreshTraces.make({})),
		ClickedCopyTraceId: ($) => $.run(CopyTraceId.make({ traceId: $.props.traceId })),
		CompletedCopyTraceId: ($, { isOk }) => $.run(ShowToast.make(copiedToast("trace ID", isOk))),
		ClickedCopyCommitSha: ($, { sha }) => $.run(CopyTraceCommitSha.make({ sha })),
		CompletedCopyCommitSha: ($, { isOk }) => $.run(ShowToast.make(copiedToast("commit SHA", isOk))),
		SelectedTab: ($, { value }) =>
			isTraceView(value) && value !== $.props.view
				? $.emit(TraceViewEvents.ChangedView({ view: value }))
				: $.model,
		ChangedSplit: ($, { message }) => {
			const panels = $.props.spanId === undefined ? 1 : 2
			const next = updateSplit(splitOf($.model, panels), message)
			return $.evolve({ split: next.model })
		},
		// A layout made before the first measurement is redone once the width is known.
		MeasuredSplitWidth: ($, { width }) => $.evolve({ splitWidth: width }),
		// Re-picking the selected span changes nothing.
		PickedSpan: ($, { spanId }) =>
			(spanId ?? undefined) === $.props.spanId
				? $.model
				: $.emit(TraceViewEvents.SelectedSpan({ spanId })),
		ChangedColorBy: ($, { colorBy }) => $.evolve({ colorBy }),
		RequestedLog: ($, { key }) => {
			const span = Option.getOrUndefined(
				Option.map(loadedOf($.queries.hierarchy), (trace) => selectedSpanOf($.props, trace)),
			)
			const traceId = Option.flatMap(Option.fromUndefinedOr(span), (s) => decodeSpanTraceId(s.traceId))
			const spanId = Option.flatMap(Option.fromUndefinedOr(span), (s) => decodeSpanId(s.spanId))
			if (span === undefined || Option.isNone(traceId) || Option.isNone(spanId)) return $.model
			return $.run(
				ReadSpanLog.make({
					traceId: traceId.value,
					spanId: spanId.value,
					startTime: span.startTime,
					durationMs: span.durationMs,
					limit: LOG_LIMIT,
					key,
				}).pipe(Command.map((log) => TraceViewMessage.ReadSpanLog({ log }))),
			)
		},
		// A log the source no longer has: the panel reads again (its `refreshKey`).
		ReadSpanLog: ($, { log }) =>
			log === null
				? $.evolve({ spanLogsRefreshVersion: Num.increment($.model.spanLogsRefreshVersion) })
				: $.evolve({
						sheetLog: log,
						isSheetOpen: true,
						sheetSession: isLogSheetOpen($.model, $.props)
							? $.model.sheetSession
							: Num.increment($.model.sheetSession),
						sheetSpanId: $.props.spanId ?? null,
					}),
		RequestedCloseLogSheet: ($) => $.evolve({ isSheetOpen: false }),
		SelectedLogSheetLog: ($, { log }) => $.evolve({ sheetLog: log }),
		CopiedInLogSheet: ($, { label, isOk }) => $.run(ShowToast.make(copiedToast(label, isOk))),
		ChoseLogSheetAttributeFilter: ($, filter) =>
			$.run(
				Navigate.make({
					url: logsHref({
						attrs: addLogAttributeFilter(undefined, filter),
						...shownWindowOf($.props, loadedOf($.queries.hierarchy), valueOf($.queries.clock)),
					}),
					isReplace: false,
				}),
			),
		// A link inside this trace selects its span; any other opens that trace at the span.
		RequestedLinkedSpan: ($, { traceId, spanId }) => {
			// The route keeps a pasted id's whitespace; the trace it loaded is the trimmed one.
			if (traceId !== Str.trim($.props.traceId))
				return $.run(
					Navigate.make({
						url: hrefOf(AppRoute.Trace({ traceId, search: { spanId, view: $.props.view } })),
						isReplace: false,
					}),
				)
			if (spanId === $.props.spanId) return $.model
			// A span past the cap, or never stored, is not in the tree: selecting it would close the panel.
			return isLoadedSpan($.queries.hierarchy, spanId)
				? $.emit(TraceViewEvents.SelectedSpan({ spanId }))
				: $.run(spanNotLoadedToast())
		},
		RequestedAttributeFilter: ($, filter) => {
			const trace = loadedOf($.queries.hierarchy)
			const isChild = Option.exists(
				trace,
				(loaded) => (selectedSpanOf($.props, loaded)?.parentSpanId ?? "") !== "",
			)
			return $.run(
				Navigate.make({
					url: attributeFilterUrl(filter, {
						isRoot: !isChild,
						window: shownWindowOf($.props, trace, valueOf($.queries.clock)),
					}),
					isReplace: false,
				}),
			)
		},
	},
	// Escape closes the span panel on the page; the peek sheet keeps its own Escape.
	subscriptions: ($) =>
		!$.props.isPeek && $.props.spanId !== undefined
			? [Subscription.make("trace-escape-closes-span", true, () => escapes)]
			: [],
	view: (h, model) => TraceViewBody(h, model, h.props, h.queries),
})
