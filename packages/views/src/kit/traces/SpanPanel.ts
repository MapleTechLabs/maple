import { Command, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { warehouseDateTimeToIso } from "@maple/query-client"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { cacheResultStyles, getCacheInfo } from "@maple/ui/lib/cache"
import { calculateSelfTime, getServiceColor, getServiceInk } from "@maple/ui/lib/colors"
import { formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { getSpanKindLabel, getSpanStatusBadgeClass } from "@maple/ui/lib/span-kind"
import { cn } from "@maple/ui/lib/utils"
import { DateTime, Number as Num, Array as Arr, Effect, Option, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { LoadFailure } from "../../data/load-failure"
import { formatProfileValue } from "../../profiles/profile-flamegraph-view.helpers"
import { FrameScope } from "../../profiles/profile-tree"
import { effectUiSpan, effectUiStory, hasStory, isStoryEvent } from "../../traces/effect-ui"
import { AttributeScope } from "../../traces/span-panel/message"
import { CopyState } from "../../traces/span-panel/model"
import { getCloudPlatform, outcomeBadgeStyle, type PlatformInfo } from "../../traces/span-panel/platform"
import { PROFILE_SPAN_CAP, subtreeIsCut, subtreeSpanIds, TAB_VALUES } from "../../traces/span-panel/update"
import { droppedLabel, spanFlagLabels, spanFlagsHex } from "../../traces/span-fidelity"
import { sampledLabel } from "../../traces/trace-coverage"
import { SpanNodeData, toSpanNode } from "../../traces/trace-data"
import type { LogEntry, SpanDetail, SpanProfile } from "../../traces/trace-source"
import { afterCopyStatusHold } from "../copy-button.helpers"
import type { IconName } from "../icon.helpers"
import { Badge } from "../Display"
import { DocsLink } from "../DocsLink"
import { EmptyMessage } from "../Empty"
import { ErrorState } from "../ErrorState"
import { Heading } from "../Heading"
import { HttpSpanLabel } from "../HttpSpanLabel"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { KeyValue, KeyValueList } from "../KeyValue"
import { SeverityBadge } from "../logs/SeverityBadge"
import { Pressable } from "../Pressable"
import { ProfileFlamegraph, TopFunctionsTable } from "../profiles/ProfileFlamegraph"
import { ScrollArea } from "../ScrollArea"
import { ServiceLabel } from "../ServiceLabel"
import { SidePanelFrame } from "../SidePanel"
import { Skeleton, SkeletonList } from "../Skeleton"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { TabsView } from "../Tabs"
import { TextLinkButton } from "../TextLink"
import { Timestamp } from "../Timestamp"
import { TruncatedText } from "../TruncatedText"
import { Typography } from "../Typography"
import { CommandFlow, StorySection } from "./EffectUiStory"
import {
	AttributesSection,
	CopyableValue,
	SelectableValue,
	SpanErrorSection,
	SpanEventsSection,
	SpanLinkedFromSection,
	SpanLinksSection,
	type SpanPanelViewEvents,
	type SpanPanelViewState,
	SpanScopeSection,
} from "./SpanPanelParts"
import {
	dataOf,
	LOG_LIMIT,
	matchRead,
	SpanDetailQuery,
	SpanLinkedFromQuery,
	SpanLogsQuery,
	SpanProfileQuery,
} from "./SpanQueries"

// The span detail panel (Effect UI), as `../../traces/span-panel`: the span's header, stats,
// platform and error blocks, then Details (events, links, attributes, scope) / Logs /
// Infrastructure / Profile tabs. Its reads are
// queries over `TraceSource`. The page mounts it per span (key it by span id), owns the selection
// and hears what the reader asks for; a new `refreshKey` reads everything again.

type TabValue = (typeof TAB_VALUES)[number]

export const SpanPanelProps = Schema.Struct({
	span: SpanNodeData,
	traceStartTime: Schema.String,
	totalDurationMs: Schema.Number,
	timeZone: Schema.String,
	/** Attribute rows offer Filter / Exclude (`RequestedAttributeFilter`). */
	canFilterAttributes: Schema.Boolean,
	/** The Logs tab's empty state links here. */
	logsDocsHref: Schema.optional(Schema.String),
	/** The app can back the Infrastructure tab: it passes the tab's body in the `infrastructure` slot. */
	hasInfrastructureTab: Schema.Boolean,
	/** A new value reads the span again past the source's cache. */
	refreshKey: Schema.optional(Schema.String),
})
export type SpanPanelProps = typeof SpanPanelProps.Type

export const SpanPanelModel = Schema.Struct({
	selectedTab: Schema.String,
	/** Copy status by target id (`span-name`, `attr:span:db.system`, ...). */
	copies: Schema.Record(Schema.String, CopyState),
	/** Open collapsibles by id (stack traces, JSON values, Maple internal). */
	openIds: Schema.Array(Schema.String),
	isErrorExpanded: Schema.Boolean,
	/** The Profile tab's frame scope, which its chart and its functions table share. */
	profileScope: FrameScope,
	/** Cached Logs tab badge (`"3"`, `"100+"`), keyed by `spanId:refreshKey`, kept when leaving Logs. */
	logsCountCache: Schema.NullOr(Schema.Struct({ key: Schema.String, count: Schema.NullOr(Schema.String) })),
})
export type SpanPanelModel = typeof SpanPanelModel.Type

export const SpanPanelMessage = UiSchema.TaggedEnum({
	ClickedClose: {},
	ClickedParentSpan: { spanId: Schema.String },
	ClickedLog: { key: Schema.String },
	ClickedLink: { traceId: Schema.String, spanId: Schema.String },
	ClickedCopy: { id: Schema.String, text: Schema.String },
	SucceededWriteSpanClipboard: { id: Schema.String, generation: Schema.Number },
	FailedWriteSpanClipboard: { id: Schema.String, generation: Schema.Number },
	CompletedWaitSpanCopyStatus: { id: Schema.String, generation: Schema.Number },
	ToggledCollapsible: { id: Schema.String },
	ToggledErrorExpanded: {},
	ClickedAttributeFilter: {
		scope: AttributeScope,
		key: Schema.String,
		value: Schema.String,
		isExclude: Schema.Boolean,
	},
	SelectedTab: { value: Schema.String },
	SettledSpanLogs: { count: Schema.NullOr(Schema.String) },
	RequestedScopeProfile: { scope: FrameScope },
})
export type SpanPanelMessage = typeof SpanPanelMessage.Type

/** What the panel asks of the page: close it, select or open another span, open a log, or filter the list. */
export const SpanPanelEvents = UiSchema.TaggedEnum({
	RequestedClose: {},
	RequestedSpan: { spanId: Schema.String },
	RequestedLog: { key: Schema.String },
	/** A span link was opened: the linked span, in this trace or another. */
	RequestedLinkedSpan: { traceId: Schema.String, spanId: Schema.String },
	RequestedAttributeFilter: {
		scope: AttributeScope,
		key: Schema.String,
		value: Schema.String,
		isExclude: Schema.Boolean,
	},
})
export type SpanPanelEvents = typeof SpanPanelEvents.Type

/** `useCopy`'s clipboard write, tagged with the target and generation it was for. */
export const WriteSpanClipboard = Command.make(
	"WriteSpanClipboard",
	{ args: { id: Schema.String, text: Schema.String, generation: Schema.Number } },
	({ id, text, generation }) =>
		Effect.map(writeClipboard(text), (isOk) =>
			isOk
				? SpanPanelMessage.SucceededWriteSpanClipboard({ id, generation })
				: SpanPanelMessage.FailedWriteSpanClipboard({ id, generation }),
		),
)

export const WaitSpanCopyStatus = Command.make(
	"WaitSpanCopyStatus",
	{ args: { id: Schema.String, generation: Schema.Number } },
	({ id, generation }) =>
		afterCopyStatusHold(SpanPanelMessage.CompletedWaitSpanCopyStatus({ id, generation })),
)

const readArgs = (props: SpanPanelProps) => ({
	readsCache: props.refreshKey === undefined || props.refreshKey === "",
	refreshKey: props.refreshKey ?? "",
})

const tabValues = (props: SpanPanelProps): ReadonlyArray<TabValue> =>
	Arr.filter(
		TAB_VALUES,
		(value) =>
			(value !== "profile" || props.span.isMissing !== true) &&
			(value !== "infrastructure" || props.hasInfrastructureTab),
	)

const selectedTabOf = (model: SpanPanelModel, props: SpanPanelProps): TabValue => {
	const values = tabValues(props)
	return Arr.findFirst(values, (value) => value === model.selectedTab).pipe(
		Option.orElse(() => Arr.head(values)),
		Option.getOrElse((): TabValue => "details"),
	)
}

const logsCountCacheKey = (props: SpanPanelProps): string => `${props.span.spanId}:${props.refreshKey ?? ""}`

/** The query stops at the limit, so a full page reads "100+". */
export const logCount = (
	logs: AsyncResult.AsyncResult<ReadonlyArray<LogEntry>, LoadFailure>,
): string | null =>
	Option.match(dataOf(logs), {
		onNone: () => null,
		onSome: (entries) =>
			entries.length === 0
				? null
				: entries.length >= LOG_LIMIT
					? `${LOG_LIMIT}+`
					: String(entries.length),
	})

const SpanPanelDef = Html.component({
	name: "SpanPanel",
	props: SpanPanelProps,
	model: SpanPanelModel,
	message: SpanPanelMessage,
	events: SpanPanelEvents,
	slots: ["infrastructure"],
	queries: {
		detail: {
			query: SpanDetailQuery,
			args: ({ props }) =>
				props.span.isMissing === true
					? undefined
					: {
							traceId: props.span.traceId,
							spanId: props.span.spanId,
							timestamp: props.span.startTime,
							...readArgs(props),
						},
		},
		logs: {
			query: SpanLogsQuery,
			args: ({ model, props }) =>
				selectedTabOf(model, props) !== "logs"
					? undefined
					: {
							traceId: props.span.traceId,
							spanId: props.span.spanId,
							startTime: props.span.startTime,
							durationMs: props.span.durationMs,
							limit: LOG_LIMIT,
							...readArgs(props),
						},
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? SpanPanelMessage.SettledSpanLogs({ count: logCount(result) })
					: undefined,
		},
		linkedFrom: {
			query: SpanLinkedFromQuery,
			args: ({ props }) =>
				props.span.isMissing === true
					? undefined
					: {
							traceId: props.span.traceId,
							spanId: props.span.spanId,
							timestamp: props.span.startTime,
							refreshKey: props.refreshKey ?? "",
						},
		},
		profile: {
			query: SpanProfileQuery,
			args: ({ model, props }) =>
				props.span.isMissing === true || selectedTabOf(model, props) !== "profile"
					? undefined
					: {
							traceId: props.span.traceId,
							spanIds: subtreeSpanIds(props.span),
							startTime: props.span.startTime,
							durationMs: props.span.durationMs,
							refreshKey: props.refreshKey ?? "",
						},
		},
	},
})

type H = Html.H<SpanPanelMessage>

const VIEW_EVENTS: SpanPanelViewEvents<SpanPanelMessage> = {
	clickedCopy: (id, text) => SpanPanelMessage.ClickedCopy({ id, text }),
	toggledCollapsible: (id) => SpanPanelMessage.ToggledCollapsible({ id }),
	toggledErrorExpanded: SpanPanelMessage.ToggledErrorExpanded(),
	clickedAttributeFilter: (scope, key, value, isExclude) =>
		SpanPanelMessage.ClickedAttributeFilter({ scope, key, value, isExclude }),
}

const TAB_LABELS = {
	details: { icon: "CircleInfoIcon", text: " Details" },
	logs: { icon: "FileIcon", text: " Logs" },
	profile: { icon: "FireIcon", text: " Profile" },
	infrastructure: { icon: "ServerIcon", text: " Infrastructure" },
} as const satisfies Record<TabValue, { icon: IconName; text: string }>

const epochOf = (value: string): number =>
	Option.getOrUndefined(DateTime.make(warehouseDateTimeToIso(value)))?.epochMilliseconds ?? Number.NaN

const PanelHeader = (h: H, span: SpanNodeData, state: SpanPanelViewState) => {
	const serviceColor = getServiceColor(span.serviceName)
	return HStack(h, {
		align: "center",
		justify: "between",
		className: "relative border-b px-3 py-2 shrink-0",
	}).children(
		h.span.attrs({
			"aria-hidden": "true",
			class: "absolute inset-y-0 left-0 w-0.5",
			style: styleText({ "background-color": serviceColor }),
		}),
		h.div.class("flex-1 min-w-0 mr-2 overflow-hidden").children(
			SelectableValue(
				h,
				state,
				VIEW_EVENTS,
				{
					id: "span-name",
					value: span.spanName,
					label: "span name",
					className: "flex min-w-0 items-center",
					textClassName: "min-w-0 flex-1",
				},
				[
					HttpSpanLabel(h, {
						spanName: span.spanName,
						spanAttributes: span.spanAttributes,
						spanKind: span.spanKind,
						textClassName: "font-semibold text-sm",
						showsRedaction: true,
					}),
				],
			),
			HStack(h, { gap: "1.5", align: "center", shrink: true, className: "mt-0.5" }).children(
				CopyableValue(
					h,
					state,
					VIEW_EVENTS,
					{ id: "service-name", value: span.serviceName, className: "min-w-0 truncate" },
					[
						ServiceLabel(h, { serviceName: span.serviceName, dot: "sm", size: "3xs" }).attr(
							"style",
							styleText({ color: getServiceInk(span.serviceName) }),
						),
					],
				),
				Typography(h, { size: "3xs", tone: "muted", className: "shrink-0" }).children(
					getSpanKindLabel(span.spanKind),
				),
			),
		),
		HStack(h, { gap: "0.5", align: "center", className: "shrink-0" }).children(
			IconButton(h, { label: "Close span details", size: "icon" }, [Icon(h, "XmarkIcon")]).on(
				"click",
				SpanPanelMessage.ClickedClose(),
			),
		),
	)
}

/** Duration, self time, share of trace, status, cache result and the sampling the span stands for. */
const SummaryStats = (
	h: H,
	props: SpanPanelProps,
	state: SpanPanelViewState,
	sampled: Option.Option<string>,
	dropped: Option.Option<string>,
) => {
	const { span } = props
	const node = toSpanNode(span)
	const duration = formatDuration(span.durationMs)
	const selfTimeMs = span.children.length > 0 ? calculateSelfTime(node, node.children) : null
	const traceShare =
		props.totalDurationMs > 0 ? Num.divideUnsafe(span.durationMs, props.totalDurationMs) : null
	const cacheInfo = getCacheInfo({ ...span.spanAttributes })
	return HStack(h, {
		gap: "4",
		align: "center",
		wrap: true,
		className: "gap-y-1 border-b px-3 py-1.5 text-xs shrink-0",
	}).children(
		HStack(h, { gap: "1.5" }).children(
			Icon(h, "ClockIcon", { size: 12, className: "text-muted-foreground" }),
			Typography(h, { numeric: true }).children(
				CopyableValue(h, state, VIEW_EVENTS, { id: "duration", value: duration }, [duration]),
			),
		),
		selfTimeMs !== null &&
			Typography(h, { tone: "muted", numeric: true })
				.attr("title", "Time not spent in child spans")
				.children(
					"self ",
					Typography(h, { tone: "foreground" }).children(formatDuration(selfTimeMs)),
				),
		traceShare !== null &&
			span.isMissing !== true &&
			Typography(h, { tone: "muted", numeric: true }).children(
				formatPercent(traceShare, { floor: 0.001 }),
				" of trace",
			),
		Badge(h, {
			variant: "outline",
			size: "xs",
			className: getSpanStatusBadgeClass(span.statusCode),
		}).children(span.statusCode === "" ? "Unset" : span.statusCode),
		cacheInfo?.result !== undefined &&
			cacheInfo.result !== null &&
			Badge(h, {
				variant: "outline",
				size: "xs",
				className: cacheResultStyles[cacheInfo.result],
			}).children(cacheInfo.result === "hit" ? "HIT" : "MISS"),
		Option.match(sampled, {
			onNone: () => null,
			onSome: (label) =>
				Typography(h, { tone: "muted", numeric: true })
					.attr("title", "This span was kept by sampling and stands for that many spans")
					.children(label),
		}),
		Option.match(dropped, {
			onNone: () => null,
			onSome: (label) =>
				Typography(h, { tone: "warning" })
					.attr("title", `The SDK dropped ${label} at its limits`)
					.children("truncated"),
		}),
	)
}

/** The cache summary row, for spans carrying `cache.*`. */
const CacheSummary = (h: H, span: SpanNodeData) => {
	const cacheInfo = getCacheInfo({ ...span.spanAttributes })
	if (cacheInfo === null) return null
	return HStack(h, {
		gap: "3",
		align: "center",
		className: "border-b px-3 py-1.5 text-xs shrink-0",
	}).children(
		cacheInfo.system !== null &&
			cacheInfo.system !== "" &&
			Badge(h, { variant: "outline", size: "xs", mono: true }).children(cacheInfo.system),
		cacheInfo.operation !== null &&
			cacheInfo.operation !== "" &&
			Typography(h, { tone: "muted", mono: true, className: "uppercase" }).children(
				cacheInfo.operation,
			),
		cacheInfo.name !== null &&
			cacheInfo.name !== "" &&
			TruncatedText(h, { text: cacheInfo.name, mono: true, className: "text-muted-foreground" }),
	)
}

/** The cloud platform / database block (Cloudflare, PostgreSQL, ...). */
const PlatformSummary = (
	h: H,
	platform: PlatformInfo,
	state: SpanPanelViewState,
	lead: View.Content<SpanPanelMessage> | null = null,
) =>
	h.div.class("@container/platform border-b px-3 py-2 text-xs shrink-0 space-y-1.5").children(
		HStack(h, { gap: "1.5" }).children(
			Icon(h, platform.icon, { size: 12, className: cn("shrink-0", platform.accentClassName) }),
			Typography(h, { weight: "medium" }).children(platform.label),
			platform.outcome !== null &&
				Badge(h, {
					variant: "outline",
					size: "xs",
					className: cn("ml-auto", outcomeBadgeStyle(platform.outcome)),
				}).children(platform.outcome.value),
		),
		lead,
		KeyValueList(h, {
			className: "grid grid-cols-1 gap-x-4 gap-y-1 text-2xs @min-[22rem]/platform:grid-cols-2",
		}).children(
			platform.edge !== null &&
				KeyValue(h, { label: "Edge", mono: true }, [
					HStack(h, { gap: "1", inline: true, as: "span" }).children(
						Icon(h, "GlobeIcon", { size: 10, className: "shrink-0" }),
						platform.edge,
					),
				]),
			platform.location !== null && KeyValue(h, { label: "Location", mono: true }, [platform.location]),
			...Arr.map(platform.fields, (field) =>
				KeyValue(
					h,
					{
						label: field.label,
						mono: true,
						className: field.wide === true ? "@min-[22rem]/platform:col-span-2" : undefined,
					},
					[
						field.copyable === true
							? CopyableValue(
									h,
									state,
									VIEW_EVENTS,
									{ id: `platform:${field.label}`, value: field.value },
									[field.display ?? field.value],
								)
							: (field.display ?? field.value),
					],
				),
			),
		),
	)

/** The span's window inside the trace's wall-clock track. */
const PositionBar = (h: H, props: SpanPanelProps, color: string) => {
	const offsetMs = Num.subtract(epochOf(props.span.startTime), epochOf(props.traceStartTime))
	const total = props.totalDurationMs
	if (!Number.isFinite(offsetMs) || total <= 0) return null
	const offsetPct = Num.ReducerMin.combine(
		Num.ReducerMax.combine(Num.multiply(Num.divideUnsafe(offsetMs, total), 100), 0),
		100,
	)
	const widthPct = Num.ReducerMin.combine(
		Num.ReducerMax.combine(Num.multiply(Num.divideUnsafe(props.span.durationMs, total), 100), 0.75),
		Num.subtract(100, offsetPct),
	)
	return h.div.class("py-1").children(
		h.div.class("relative h-1.5 w-full overflow-hidden rounded-full bg-muted").children(
			h.div.attrs({
				class: "absolute inset-y-0 rounded-full",
				style: styleText({ left: `${offsetPct}%`, width: `${widthPct}%`, "background-color": color }),
			}),
		),
		HStack(h, {
			align: "stretch",
			justify: "between",
			className: "mt-1 text-3xs text-muted-foreground tabular-nums",
		}).children(
			offsetMs < 0
				? Typography(h, { tone: "warning" })
						.attr("title", "Starts before the trace root: the clocks disagree")
						.children("−", formatDuration(Math.abs(offsetMs)), " (clock skew)")
				: h.span.children("+", formatDuration(offsetMs)),
			h.span.children(formatDuration(total), " total"),
		),
	)
}

const SpanCard = (
	h: H,
	props: SpanPanelProps,
	state: SpanPanelViewState,
	color: string,
	traceState: string,
	dropped: Option.Option<string>,
	flags: number | null,
) => {
	const { span } = props
	const flagLabels = spanFlagLabels(flags)
	return h.div.class("space-y-1").children(
		Heading(h, { level: 4, variant: "label" }).children("Span"),
		h.div.class("rounded-md border p-2 space-y-1 text-xs").children(
			span.isMissing !== true && PositionBar(h, props, color),
			KeyValueList(h, { className: "gap-1" }).children(
				KeyValue(h, { label: "Start time", mono: true }, [
					CopyableValue(h, state, VIEW_EVENTS, { id: "start-time", value: span.startTime }, [
						Timestamp(h, {
							value: span.startTime,
							timeZone: props.timeZone,
							withMilliseconds: true,
							className: "cursor-pointer",
						}),
					]),
				]),
				KeyValue(h, { label: "Span ID", mono: true }, [
					CopyableValue(h, state, VIEW_EVENTS, { id: "span-id", value: span.spanId }, [
						span.spanId,
					]),
				]),
				span.parentSpanId !== "" &&
					KeyValue(h, { label: "Parent span ID", mono: true }, [
						SelectableValue(
							h,
							state,
							VIEW_EVENTS,
							{ id: "parent-span-id", value: span.parentSpanId, label: "parent span ID" },
							[
								TextLinkButton(h, {
									tone: "foreground",
									isMono: true,
									className: "underline decoration-dotted",
								})
									.attr("title", "Select the parent span")
									.on(
										"click",
										SpanPanelMessage.ClickedParentSpan({ spanId: span.parentSpanId }),
									)
									.children(span.parentSpanId),
							],
						),
					]),
				traceState !== "" &&
					KeyValue(h, { label: "Trace state", mono: true, wrap: true }, [
						CopyableValue(
							h,
							state,
							VIEW_EVENTS,
							{ id: "trace-state", value: traceState, label: "trace state" },
							[traceState],
						),
					]),
				flags !== null &&
					flagLabels.length > 0 &&
					KeyValue(h, { label: "Flags", title: `OTLP span flags ${spanFlagsHex(flags)}` }, [
						HStack(h, { gap: "2", wrap: true, justify: "end" }).children(
							Arr.map(flagLabels, (flag) =>
								Typography(h, { tone: flag.id === "not-sampled" ? "warning" : "foreground" })
									.attrs({ title: flag.title, "data-flag": flag.id })
									.children(flag.text),
							),
						),
					]),
				Option.match(dropped, {
					onNone: () => false,
					onSome: (label) =>
						KeyValue(
							h,
							{
								label: "Dropped by SDK",
								title: "Left off the span when it passed the SDK's attribute, event or link limit",
							},
							[Typography(h, { tone: "warning" }).children(label)],
						),
				}),
			),
		),
	)
}

/** The span and resource attributes: full maps once loaded, the trimmed ones if that fails. */
const AttributesBody = (
	h: H,
	span: SpanNodeData,
	detail: AsyncResult.AsyncResult<Option.Option<SpanDetail>, LoadFailure>,
	state: SpanPanelViewState,
	isFilterable: boolean,
	linkedFromSection: View.Content<SpanPanelMessage> | false,
) => {
	const section = (scope: AttributeScope, attributes: Readonly<Record<string, string>>, title: string) =>
		AttributesSection(h, state, VIEW_EVENTS, scope, attributes, title, { isFilterable })
	if (span.isMissing === true) return [section("span", span.spanAttributes, "Span attributes")]
	return matchRead<Option.Option<SpanDetail>, ReadonlyArray<View.Content<SpanPanelMessage> | false | null>>(
		detail,
		{
			onEmpty: () => [
				h.div
					.class("space-y-2")
					.children(
						Skeleton(h, { className: "h-4 w-32" }),
						Skeleton(h, { className: "h-24 w-full" }),
						Skeleton(h, { className: "h-4 w-32" }),
						Skeleton(h, { className: "h-24 w-full" }),
					),
			],
			onFailure: () => [
				h.p
					.class("rounded-md border border-dashed px-2 py-1.5 text-2xs text-muted-foreground")
					.children("Couldn't load all attributes. Showing the ones loaded with the trace."),
				section("span", span.spanAttributes, "Span attributes"),
				section("resource", span.resourceAttributes, "Resource attributes"),
				// Its own read: the spans that link here can be known while the detail is not.
				linkedFromSection,
			],
			onData: (found) => {
				const full = detailOr(span, found)
				const ui = effectUiSpan(span.spanName, full.spanAttributes)
				// A Command's or navigation's messages are its story; the Events list keeps the rest.
				const isStory = hasStory(ui)
				return [
					isStory &&
						StorySection(h, effectUiStory(full.events), {
							command: ui !== null && ui.kind === "command" ? ui : null,
							spanName: span.spanName,
						}),
					SpanEventsSection(
						h,
						state,
						VIEW_EVENTS,
						isStory ? Arr.filter(full.events, (event) => !isStoryEvent(event)) : full.events,
					),
					SpanLinksSection(h, state, VIEW_EVENTS, full.links ?? [], (link) =>
						SpanPanelMessage.ClickedLink({ traceId: link.traceId, spanId: link.spanId }),
					),
					linkedFromSection,
					section("span", full.spanAttributes, "Span attributes"),
					section("resource", full.resourceAttributes, "Resource attributes"),
					SpanScopeSection(h, state, VIEW_EVENTS, full.scope),
				]
			},
		},
	)
}

/** The source's row for the span, else the trace's trimmed maps. */
const detailOr = (span: SpanNodeData, found: Option.Option<SpanDetail>): SpanDetail =>
	Option.getOrElse(found, () => ({
		spanAttributes: span.spanAttributes,
		resourceAttributes: span.resourceAttributes,
		events: [],
	}))

const LogEntryView = <M>(h: Html.H<M>, log: LogEntry, timeZone: string, onLog: (key: string) => M) =>
	Pressable(h, {
		className:
			"block w-full p-2 text-left hover:bg-surface-sunken active:bg-surface-sunken cursor-pointer",
	})
		.on("click", onLog(log.key))
		.children(
			HStack(h, {
				gap: "2",
				align: "center",
				className: "text-3xs text-muted-foreground mb-1",
			}).children(
				Timestamp(h, { value: log.timestamp, timeZone, className: "cursor-pointer" }),
				SeverityBadge(h, { severity: log.severityText, className: "h-4 px-1" }),
			),
			Typography(h, {
				size: "xs",
				mono: true,
				as: "p",
				className: "whitespace-pre-wrap break-all line-clamp-3",
			}).children(log.body),
		)

/** The logs carrying a span's context; a row click sends `onLog` with the log's key. */
export const SpanLogsView = <M>(
	h: Html.H<M>,
	logs: AsyncResult.AsyncResult<ReadonlyArray<LogEntry>, LoadFailure>,
	timeZone: string,
	docsHref: string | undefined,
	onLog: (key: string) => M,
) =>
	matchRead(logs, {
		onEmpty: () =>
			SkeletonList(h, {
				rows: 3,
				gap: "2",
				className: "p-2",
				renderRow: () =>
					h.div
						.class("space-y-1")
						.children(
							Skeleton(h, { className: "h-3 w-24" }),
							Skeleton(h, { className: "h-4 w-full" }),
						),
			}),
		onFailure: (failure) =>
			ErrorState(h, { failure, title: "Couldn't load logs", variant: "inline", className: "px-4" }),
		onData: (entries) =>
			entries.length === 0
				? EmptyMessage(h, { className: "flex flex-col items-center gap-2" }).children(
						"No logs carry this span's trace context. Logs link here when your log bridge runs inside the active span.",
						docsHref !== undefined && DocsLink(h, docsHref),
					)
				: h.div
						.class("divide-y")
						.children(Arr.map(entries, (log) => LogEntryView(h, log, timeZone, onLog))),
	})

/** The CPU the span and the spans under it used, as a flame graph and its top functions. */
const SpanProfileBody = (h: H, span: SpanNodeData, profile: SpanProfile, scope: FrameScope) => {
	const input = { stacks: profile.stacks, totalValue: profile.totalValue }
	return h.div.class("space-y-3 p-3").children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			`${formatProfileValue(profile.totalValue, profile.sampleUnit)} of ${profile.sampleType} sampled while this span and the spans under it were running.`,
			subtreeIsCut(span) &&
				` It covers the first ${formatNumber(PROFILE_SPAN_CAP)} spans in this subtree, this span included, widest levels first.`,
		),
		ProfileFlamegraph(h, {
			props: {
				id: `span-profile-${span.spanId}`,
				input,
				unit: profile.sampleUnit,
				scope,
				maxRows: 14,
				isCompact: true,
			},
			onEmit: {
				RequestedScope: ({ scope: next }) => SpanPanelMessage.RequestedScopeProfile({ scope: next }),
			},
		}),
		TopFunctionsTable(h, input, { unit: profile.sampleUnit, limit: 8, compact: true, scope }),
	)
}

const toggled = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
	ids.includes(id) ? Arr.filter(ids, (open) => open !== id) : [...ids, id]

/**
 * The span panel: `SpanPanel(h, { key: span.spanId, props, onEmit, slots: { infrastructure } })`.
 * Its reads need `SpanQueriesLayer` over the app's `TraceSource`, provided where the page lives (a
 * component with slots takes no `Component.provide` of its own).
 */
export const SpanPanel = SpanPanelDef.make({
	init: () => ({
		selectedTab: "details",
		copies: {},
		openIds: [],
		isErrorExpanded: false,
		profileScope: "all",
		logsCountCache: null,
	}),
	update: {
		ClickedClose: ($) => $.emit(SpanPanelEvents.RequestedClose()),
		ClickedParentSpan: ($, { spanId }) => $.emit(SpanPanelEvents.RequestedSpan({ spanId })),
		ClickedLog: ($, { key }) => $.emit(SpanPanelEvents.RequestedLog({ key })),
		ClickedLink: ($, link) => $.emit(SpanPanelEvents.RequestedLinkedSpan(link)),
		ClickedCopy: ($, { id, text }) => {
			const generation = Num.increment($.model.copies[id]?.generation ?? 0)
			const status = $.model.copies[id]?.status ?? "idle"
			const copies = Rec.set($.model.copies, id, { status, generation })
			return text === ""
				? $.evolve({ copies: Rec.set(copies, id, { status: "error", generation }) }).run(
						WaitSpanCopyStatus.make({ id, generation }),
					)
				: $.evolve({ copies }).run(WriteSpanClipboard.make({ id, text, generation }))
		},
		SucceededWriteSpanClipboard: ($, { id, generation }) =>
			$.model.copies[id]?.generation === generation
				? $.evolve({ copies: Rec.set($.model.copies, id, { status: "copied", generation }) }).run(
						WaitSpanCopyStatus.make({ id, generation }),
					)
				: $.model,
		FailedWriteSpanClipboard: ($, { id, generation }) =>
			$.model.copies[id]?.generation === generation
				? $.evolve({ copies: Rec.set($.model.copies, id, { status: "error", generation }) }).run(
						WaitSpanCopyStatus.make({ id, generation }),
					)
				: $.model,
		CompletedWaitSpanCopyStatus: ($, { id, generation }) =>
			$.model.copies[id]?.generation === generation
				? $.evolve({ copies: Rec.set($.model.copies, id, { status: "idle", generation }) })
				: $.model,
		ToggledCollapsible: ($, { id }) => $.evolve({ openIds: toggled($.model.openIds, id) }),
		ToggledErrorExpanded: ($) => $.evolve({ isErrorExpanded: (isExpanded) => !isExpanded }),
		ClickedAttributeFilter: ($, filter) => $.emit(SpanPanelEvents.RequestedAttributeFilter(filter)),
		SelectedTab: ($, { value }) => $.evolve({ selectedTab: value }),
		SettledSpanLogs: ($, { count }) => {
			const key = logsCountCacheKey($.props)
			return $.model.logsCountCache?.key === key && $.model.logsCountCache.count === count
				? $.model
				: $.evolve({ logsCountCache: { key, count } })
		},
		RequestedScopeProfile: ($, { scope }) => $.evolve({ profileScope: scope }),
	},
	view: (h, model) => {
		const props = h.props
		const { span } = props
		const { detail, logs, profile } = h.queries
		const state: SpanPanelViewState = model
		const serviceColor = getServiceColor(span.serviceName)
		const spanAttrs = Option.match(dataOf(detail), {
			onNone: () => span.spanAttributes,
			onSome: (found) => detailOr(span, found).spanAttributes,
		})
		// The span's own row, once read: its trace state and sampling ride on it.
		const row = Option.flatten(dataOf(detail))
		const traceState = Option.getOrElse(
			Option.flatMapNullishOr(row, (found) => found.traceState),
			() => "",
		)
		const sampled = Option.flatMap(row, (found) => sampledLabel(found.sampleRate))
		// Unknown counts and flags (a row from before the columns) draw nothing.
		const dropped = Option.flatMap(row, droppedLabel)
		const flags = Option.getOrNull(Option.flatMapNullishOr(row, (found) => found.flags))
		const platform = getCloudPlatform(spanAttrs, span.spanName)
		const ui = effectUiSpan(span.spanName, spanAttrs)
		const hasProfileTab = span.isMissing !== true
		const values = tabValues(props)
		const selected = selectedTabOf(model, props)
		const count =
			logCount(logs) ??
			(model.logsCountCache?.key === logsCountCacheKey(props) ? model.logsCountCache.count : null)
		const panel = (value: string) => {
			if (value === "details")
				return [
					h.div.class("p-3 space-y-3").children(
						SpanCard(h, props, state, serviceColor, traceState, dropped, flags),
						...AttributesBody(
							h,
							span,
							detail,
							state,
							props.canFilterAttributes,
							// An add-on to the span's own row: while it loads or fails, nothing shows.
							SpanLinkedFromSection(
								h,
								state,
								VIEW_EVENTS,
								Option.getOrUndefined(dataOf(h.queries.linkedFrom)),
								props.timeZone,
								(link) =>
									SpanPanelMessage.ClickedLink({
										traceId: link.traceId,
										spanId: link.spanId,
									}),
							),
						),
					),
				]
			if (value === "profile" && hasProfileTab)
				return [
					matchRead(profile, {
						onEmpty: () => h.div.class("p-3").children(Skeleton(h, { className: "h-48 w-full" })),
						onFailure: (failure) =>
							ErrorState(h, {
								failure,
								title: "Couldn't load the profile",
								variant: "inline",
								className: "px-4",
							}),
						onData: (read) =>
							read === null
								? EmptyMessage(h).children(
										"No samples were linked to this span or the spans under it",
									)
								: SpanProfileBody(h, span, read, model.profileScope),
					}),
				]
			if (value === "infrastructure" && props.hasInfrastructureTab)
				return [h.div.class("p-3").children(h.slots.infrastructure)]
			return [
				SpanLogsView(h, logs, props.timeZone, props.logsDocsHref, (key) =>
					SpanPanelMessage.ClickedLog({ key }),
				),
			]
		}
		return SidePanelFrame(h).children(
			PanelHeader(h, span, state),
			ScrollArea(h, { className: "min-h-0 flex-1", idPrefix: "span-panel-scroll" }).children(
				SummaryStats(h, props, state, sampled, dropped),
				CacheSummary(h, span),
				platform !== null &&
					PlatformSummary(
						h,
						platform,
						state,
						ui !== null && ui.kind === "command" ? CommandFlow(h, span.spanName, ui) : null,
					),
				span.statusCode === "Error" &&
					span.statusMessage !== "" &&
					SpanErrorSection(h, state, VIEW_EVENTS, {
						message: span.statusMessage,
						prompt: {
							serviceName: span.serviceName,
							operation: span.spanName,
							attributes: spanAttrs,
						},
					}),
				TabsView(h, {
					idBase: 32,
					values,
					selected,
					onSelect: (value) => SpanPanelMessage.SelectedTab({ value }),
					variant: "underline",
					labels: Arr.map(values, (value) => TAB_LABELS[value].text),
					listClassName:
						"sticky top-0 z-10 w-full bg-background px-4 *:data-[slot=tabs-tab]:grow-0",
					panelClassName: "mt-0",
					tabContent: (value, label) => {
						const shown = Option.getOrElse(
							Arr.findFirst(values, (candidate) => candidate === value),
							(): TabValue => "details",
						)
						const badge = value === "logs" ? count : null
						return [
							Icon(h, TAB_LABELS[shown].icon, { size: 14 }),
							label,
							...(badge === null
								? []
								: [
										Badge(h, {
											variant: "secondary",
											size: "xs",
											className: "ml-1 px-1.5",
										}).children(badge),
									]),
						]
					},
					panel,
					hasPanel: () => true,
				}),
			),
		)
	},
})
