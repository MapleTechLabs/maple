// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The loaded trace: the anatomy strip over the view tabs, the span panel beside them, the log sheet. */
import { Component, Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { TraceFlow, TraceFlowEvents } from "@maple/views/kit/flow/TraceFlow"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { SpanPanel, SpanPanelEvents } from "@maple/views/kit/traces/SpanPanel"
import { Timeline, TimelineEvents } from "@maple/views/kit/traces/Timeline"
import { MissingSpanNotice, TraceTruncationNotice } from "@maple/views/kit/traces/TraceTruncationNotice"
import { Waterfall, WaterfallEvents } from "@maple/views/kit/traces/Waterfall"
import { LogSheet, LogSheetEvents } from "@maple/views/logs/sheet/LogSheet"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Array as Arr, Effect } from "effect"
import { traceHash } from "../../lib/log-sheet"
import type { TimeFormat } from "../../lib/local-time"
import { type LocalTraceDetailModel, LocalTraceDetailMessage, TAB_VALUES, type TraceView } from "./def"
import { AnatomyStrip } from "./TraceDetailParts"

type H = Html.H<LocalTraceDetailMessage>

const TAB_ICON = new Map<string, IconName>([
	["waterfall", "MenuIcon"],
	["timeline", "FireIcon"],
	["flow", "NetworkNodesIcon"],
])

const picked = (spanId: string | null) => LocalTraceDetailMessage.PickedSpan({ spanId })

/**
 * A deep-linked panel opens with nothing focused, so the page's Escape handler would never hear
 * the key: take focus then. A click keeps focus where it was (the timeline's keyboard navigation).
 */
export const FocusSpanPanel = Mount.make("FocusLocalSpanPanel", {}, (element: HTMLElement) =>
	Effect.sync(() => {
		if (document.activeElement === null || document.activeElement === document.body)
			element.focus({ preventScroll: true })
	}).pipe(Effect.as(Component.noop)),
)

export type BodyInputs = Readonly<{
	trace: TraceData
	view: TraceView
	selected: SpanNodeData | undefined
	/** The span the URL names, loaded or not. */
	spanId: string | undefined
	timeFormat: TimeFormat
}>

const TabPanel = (h: H, model: LocalTraceDetailModel, inputs: BodyInputs, value: string) => {
	if (value !== inputs.view) return undefined
	const { trace } = inputs
	const selectedSpanId = inputs.selected?.spanId ?? null
	const traceStartTime = trace.traceStartTime ?? ""
	if (value === "timeline")
		return [
			Timeline(h, {
				key: "trace-timeline",
				props: {
					trace,
					traceStartTime,
					selectedSpanId,
					colorBy: model.colorBy,
					spanEvents: null,
					idPrefix: "trace-timeline",
				},
				onEmit: (event) =>
					TimelineEvents.match(event, {
						SelectedSpan: ({ spanId }) => picked(spanId),
						ChangedColorBy: ({ colorBy }) => LocalTraceDetailMessage.ChangedColorBy({ colorBy }),
					}),
			}),
		]
	if (value === "waterfall")
		return [
			Waterfall(h, {
				key: "trace-waterfall",
				props: {
					rootSpans: trace.rootSpans,
					totalDurationMs: trace.totalDurationMs,
					traceStartTime,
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
				rootSpans: trace.rootSpans,
				totalDurationMs: trace.totalDurationMs,
				services: [...new Set(Arr.map(trace.spans, (span) => span.serviceName))],
				selectedSpanId,
			},
			onEmit: (event) => TraceFlowEvents.match(event, { SelectedSpan: ({ spanId }) => picked(spanId) }),
		}),
	]
}

/** Waterfall, Timeline and Flow over the trace (timeline by default). */
const TraceViewTabs = (h: H, model: LocalTraceDetailModel, inputs: BodyInputs) =>
	TabsView(h, {
		key: "trace-view-tabs",
		idBase: 23,
		values: TAB_VALUES,
		selected: inputs.view,
		variant: "underline",
		labels: ["Waterfall", "Timeline", "Flow"],
		className: "flex flex-col h-full",
		listClassName: "shrink-0",
		panelClassName: "flex-1 min-h-0",
		tabContent: (value, label) => [Icon(h, TAB_ICON.get(value) ?? "FireIcon", { size: 14 }), label],
		panel: (value) => TabPanel(h, model, inputs, value),
		onSelect: (value) => LocalTraceDetailMessage.SelectedTab({ value }),
	})

/** The shared span panel beside the trace; it takes focus when deep-linked so Escape closes it. */
const SpanPanelAside = (h: H, inputs: BodyInputs, span: SpanNodeData, refreshKey: string) =>
	h.aside
		.attrs({
			tabindex: "-1",
			class: "flex h-full w-full shrink-0 flex-col overflow-hidden border-l outline-none sm:w-[28rem]",
		})
		.onMount(FocusSpanPanel())
		.children(
			SpanPanel(h, {
				// The panel stays mounted across selections, so its tab does too.
				key: "span-panel",
				props: {
					span,
					traceStartTime: inputs.trace.traceStartTime ?? "",
					totalDurationMs: inputs.trace.totalDurationMs,
					timeZone: inputs.timeFormat.timeZone,
					// Local renders the attributes without filter actions.
					canFilterAttributes: false,
					hasInfrastructureTab: false,
					refreshKey,
				},
				onEmit: (event) =>
					SpanPanelEvents.match(event, {
						RequestedClose: () => picked(null),
						RequestedSpan: ({ spanId }) => picked(spanId),
						RequestedLog: ({ key }) => LocalTraceDetailMessage.RequestedLog({ key }),
						RequestedLinkedSpan: (link) => LocalTraceDetailMessage.RequestedLinkedSpan(link),
						RequestedAttributeFilter: () => undefined,
					}),
				slots: { infrastructure: h.text("") },
			}),
		)

const SpanLogSheet = (h: H, model: LocalTraceDetailModel, timeFormat: TimeFormat) =>
	LogSheet(h, {
		key: "span-log-sheet",
		props: {
			id: "span-log-sheet",
			log: model.sheetLog,
			open: model.isSheetOpen,
			isPage: false,
			session: String(model.sheetSession),
			scope: LOCAL_ORG_ID,
			pinnedNamespace: null,
			hasInfra: false,
			timeZone: timeFormat.timeZone,
			hourCycle: "h23",
			canFilter: false,
			logPagePath: null,
			traceHref: traceHash,
		},
		onEmit: (event) =>
			LogSheetEvents.match(event, {
				RequestedClose: () => LocalTraceDetailMessage.RequestedCloseSheet(),
				Copied: () => undefined,
				ChoseAttributeFilter: () => undefined,
				SelectedLog: ({ log }) => LocalTraceDetailMessage.SelectedSheetLog({ log }),
			}),
		slots: { infrastructure: h.text("") },
	})

export const LoadedBody = (h: H, model: LocalTraceDetailModel, inputs: BodyInputs, refreshKey: string) =>
	HStack(h, { align: "stretch", className: "h-full min-h-0" }).children(
		VStack(h, { shrink: true, grow: true }).children(
			h.div
				.class(stripClass("header", "shrink-0 space-y-2"))
				.children(
					AnatomyStrip(h, inputs.trace),
					TraceTruncationNotice(h, inputs.trace),
					MissingSpanNotice(h, inputs.trace, inputs.spanId),
				),
			h.div.class("min-h-0 flex-1").children(TraceViewTabs(h, model, inputs)),
		),
		inputs.selected !== undefined && SpanPanelAside(h, inputs, inputs.selected, refreshKey),
		model.sheetLog !== null && SpanLogSheet(h, model, inputs.timeFormat),
	)
