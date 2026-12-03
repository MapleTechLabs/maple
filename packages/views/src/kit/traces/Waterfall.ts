// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Schema, Stream } from "effect"
import {
	collectAllCollapsibleIds,
	collectAncestorIds,
	computeCollapseOneLevel,
	computeDefaultExpandedSpanIds,
	computeExpandOneLevel,
} from "../../traces/auto-collapse"
import { SpanNodeData, toSpanNode } from "../../traces/trace-data"
import { VirtualRow } from "../../traces/waterfall/model"
import type { RowContext } from "../../traces/waterfall/row"
import { collectParentIdsByLevel, countSpans, flatTreeOf, type TreeRow } from "../../traces/waterfall/tree"
import { EmptyMessage } from "../Empty"
import { Eyebrow } from "../Eyebrow"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"
import { DepthControls } from "./DepthControls"
import { KEYS_ATTRIBUTE, SELECTED_ATTRIBUTE, VirtualizeWaterfall } from "./VirtualizeWaterfall"
import { WaterfallRow, type WaterfallRowEvents } from "./WaterfallRow"

// The Waterfall tab of the trace detail page (Effect UI), as `../../traces/waterfall`: the span
// tree as virtualized rows with depth controls. The page owns the selection: a click asks for it
// (`SelectedSpan`), and a new `selectedSpanId` opens that span's ancestors without undoing the
// user's own toggles.

export const WaterfallProps = Schema.Struct({
	rootSpans: Schema.Array(SpanNodeData),
	totalDurationMs: Schema.Number,
	traceStartTime: Schema.String,
	selectedSpanId: Schema.NullOr(Schema.String),
	/** Lays every shown row out at this height before the browser measures, so a small trace server-renders whole. */
	initialRowHeight: Schema.optional(Schema.Number),
})
export type WaterfallProps = typeof WaterfallProps.Type

export const WaterfallModel = Schema.Struct({
	/** Span ids whose children show. */
	expanded: Schema.Array(Schema.String),
	/** The selection the expansion has caught up with. */
	selectedSpanId: Schema.NullOr(Schema.String),
	virtualRows: Schema.Array(VirtualRow),
	totalSize: Schema.Number,
})
export type WaterfallModel = typeof WaterfallModel.Type

export const WaterfallMessage = UiSchema.TaggedEnum({
	ClickedToggle: { spanId: Schema.String },
	ClickedRow: { spanId: Schema.String },
	ClickedCollapseOneLevel: {},
	ClickedExpandOneLevel: {},
	ClickedCollapseAll: {},
	ClickedExpandAll: {},
	ChangedVirtualWindow: { rows: Schema.Array(VirtualRow), totalSize: Schema.Number },
	ChangedSelection: { spanId: Schema.NullOr(Schema.String) },
})
export type WaterfallMessage = typeof WaterfallMessage.Type

export const WaterfallEvents = UiSchema.TaggedEnum({
	/** A row was clicked: the page selects it. */
	SelectedSpan: { spanId: Schema.String },
})
export type WaterfallEvents = typeof WaterfallEvents.Type

const WaterfallDef = Html.component({
	name: "Waterfall",
	props: WaterfallProps,
	model: WaterfallModel,
	message: WaterfallMessage,
	events: WaterfallEvents,
})

const spanCounts = new WeakMap<ReadonlyArray<SpanNodeData>, number>()

/** Every span in the tree, counted once per tree. */
const totalSpans = (rootSpans: ReadonlyArray<SpanNodeData>): number => {
	const cached = spanCounts.get(rootSpans)
	if (cached !== undefined) return cached
	const count = countSpans(rootSpans)
	spanCounts.set(rootSpans, count)
	return count
}

const nodesOf = (rootSpans: ReadonlyArray<SpanNodeData>) => Arr.map(rootSpans, toSpanNode)

const ROW_EVENTS: WaterfallRowEvents<WaterfallMessage> = {
	clickedToggle: (spanId) => WaterfallMessage.ClickedToggle({ spanId }),
	clickedRow: (spanId) => WaterfallMessage.ClickedRow({ spanId }),
}

const Header = (h: Html.H<WaterfallMessage>, shown: number, total: number) =>
	HStack(h, {
		align: "center",
		className:
			"@container/row shrink-0 border-b bg-surface-sunken px-2 py-1.5 text-xs font-medium text-muted-foreground",
	}).children(
		HStack(h, {
			gap: "2",
			align: "center",
			shrink: true,
			grow: true,
			className: "overflow-hidden",
		}).children(
			DepthControls(h, {
				onCollapseOneLevel: WaterfallMessage.ClickedCollapseOneLevel(),
				onExpandOneLevel: WaterfallMessage.ClickedExpandOneLevel(),
				onCollapseAll: WaterfallMessage.ClickedCollapseAll(),
				onExpandAll: WaterfallMessage.ClickedExpandAll(),
				triggerIds: [
					"waterfall-depth-0",
					"waterfall-depth-1",
					"waterfall-depth-2",
					"waterfall-depth-3",
				],
			}),
			shown < total &&
				Typography(h, {
					size: "3xs",
					weight: "normal",
					numeric: true,
					className: "shrink-0",
				}).children(
					String(shown),
					" of ",
					String(total),
					h.span.class("hidden @min-[420px]/row:inline").children(" spans"),
				),
		),
		HStack(h, { gap: "2", align: "center", className: "shrink-0 ml-2" }).children(
			Eyebrow(h, { className: "hidden w-48 @min-[560px]/row:block" }, ["Timeline"]),
			Eyebrow(h, { className: "w-16 text-right" }, ["Duration"]),
			Eyebrow(h, { className: "w-14 text-center" }, ["Status"]),
		),
	)

/** One positioned row of the window; `h.lazy` skips it while nothing it shows changed. */
const PlacedRow = (
	h: Html.H<WaterfallMessage>,
	row: TreeRow,
	index: number,
	start: number,
	totalDurationMs: number,
	traceStartTime: string,
	isExpanded: boolean,
	isSelected: boolean,
) => {
	const ctx: RowContext = { totalDurationMs, traceStartTime, isExpanded, isSelected }
	return h.div
		.key(row.node.spanId)
		.attrs({
			"data-index": String(index),
			style: styleText({
				position: "absolute",
				top: "0px",
				left: "0px",
				width: "100%",
				transform: `translateY(${start}px)`,
			}),
		})
		.children(WaterfallRow(h, row, ctx, ROW_EVENTS))
}

const withExpanded = (next: ReadonlySet<string>) => [...next]

/** The waterfall: `Waterfall(h, { props, onEmit: { SelectedSpan } })`. */
export const Waterfall = WaterfallDef.make({
	init: ({ props }) => {
		const expanded = [
			...computeDefaultExpandedSpanIds(
				nodesOf(props.rootSpans),
				props.selectedSpanId === null ? {} : { keepVisibleSpanId: props.selectedSpanId },
			),
		]
		const height = props.initialRowHeight ?? 0
		const rows = height === 0 ? [] : flatTreeOf(props.rootSpans, expanded).rows
		return {
			expanded,
			selectedSpanId: props.selectedSpanId,
			virtualRows: Arr.map(rows, (_, index) => ({ index, start: index * height })),
			totalSize: rows.length * height,
		}
	},
	update: {
		ClickedToggle: ($, { spanId }) => {
			const next = new Set($.model.expanded)
			if (next.has(spanId)) next.delete(spanId)
			else next.add(spanId)
			return $.evolve({ expanded: withExpanded(next) })
		},
		ClickedRow: ($, { spanId }) => $.emit(WaterfallEvents.SelectedSpan({ spanId })),
		ClickedExpandOneLevel: ($) =>
			$.evolve({
				expanded: withExpanded(
					computeExpandOneLevel(
						new Set($.model.expanded),
						collectParentIdsByLevel($.props.rootSpans),
					),
				),
			}),
		ClickedCollapseOneLevel: ($) =>
			$.evolve({
				expanded: withExpanded(
					computeCollapseOneLevel(
						new Set($.model.expanded),
						collectParentIdsByLevel($.props.rootSpans),
					),
				),
			}),
		ClickedCollapseAll: ($) => $.evolve({ expanded: [] }),
		ClickedExpandAll: ($) =>
			$.evolve({ expanded: withExpanded(collectAllCollapsibleIds(nodesOf($.props.rootSpans))) }),
		ChangedVirtualWindow: ($, { rows, totalSize }) => $.evolve({ virtualRows: rows, totalSize }),
		// A selection made after mount: union its ancestors into the expanded set.
		ChangedSelection: ($, { spanId }) => {
			if (spanId === $.model.selectedSpanId) return $.model
			if (spanId === null) return $.evolve({ selectedSpanId: null })
			const current = new Set($.model.expanded)
			const missing = Arr.filter(
				[...collectAncestorIds(nodesOf($.props.rootSpans), spanId)],
				(id) => !current.has(id),
			)
			return $.evolve({
				selectedSpanId: spanId,
				expanded: (expanded) => (missing.length === 0 ? expanded : [...expanded, ...missing]),
			})
		},
	},
	subscriptions: ($) => [
		Subscription.make("WaterfallSelection", $.props.selectedSpanId ?? "", (spanId) =>
			Stream.make(WaterfallMessage.ChangedSelection({ spanId: spanId === "" ? null : spanId })),
		),
	],
	view: (h, model) => {
		const props = h.props
		if (props.rootSpans.length === 0)
			return EmptyMessage(h, { bordered: true, className: "p-8" }).children(
				"No spans found for this trace",
			)
		const { rows: flat, expanded, keys } = flatTreeOf(props.rootSpans, model.expanded)
		return VStack(h, { className: "h-full overflow-hidden rounded-md border" }).children(
			Header(h, flat.length, totalSpans(props.rootSpans)),
			h.div
				.attrs({
					class: "flex-1 min-h-0 overflow-auto",
					[`data-${KEYS_ATTRIBUTE}`]: keys,
					[`data-${SELECTED_ATTRIBUTE}`]: props.selectedSpanId ?? "",
				})
				.onMount(
					VirtualizeWaterfall().pipe(
						Mount.map(({ rows, totalSize }) =>
							WaterfallMessage.ChangedVirtualWindow({ rows, totalSize }),
						),
					),
				)
				.children(
					h.div
						.attr(
							"style",
							styleText({
								height: `${model.totalSize}px`,
								position: "relative",
								width: "100%",
							}),
						)
						.children(
							Arr.flatMap(model.virtualRows, (item) => {
								const row = flat[item.index]
								return row === undefined
									? []
									: [
											h.lazy(
												PlacedRow,
												row,
												item.index,
												item.start,
												props.totalDurationMs,
												props.traceStartTime,
												expanded.has(row.node.spanId),
												props.selectedSpanId === row.node.spanId,
											),
										]
							}),
						),
				),
		)
	},
})
