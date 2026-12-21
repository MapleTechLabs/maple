import { Mount, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Option, Schema, Stream, String as Str } from "effect"
import {
	collectAllCollapsibleIds,
	collectAncestorIds,
	computeCollapseOneLevel,
	computeDefaultExpandedSpanIds,
	computeExpandOneLevel,
} from "../../traces/auto-collapse"
import { matchAt, searchSpans, stepMatchCursor } from "../../traces/span-search"
import { SpanNodeData, toSpanNodes } from "../../traces/trace-data"
import { VirtualRow } from "../../traces/waterfall/model"
import type { RowContext, RowSearch } from "../../traces/waterfall/row"
import { collectParentIdsByLevel, countSpans, flatTreeOf, type TreeRow } from "../../traces/waterfall/tree"
import { EmptyMessage } from "../Empty"
import { Eyebrow } from "../Eyebrow"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Typography } from "../Typography"
import { DepthControls } from "./DepthControls"
import { SpanSearchBar } from "./SpanSearchBar"
import {
	FOCUS_ATTRIBUTE,
	focusValue,
	KEYS_ATTRIBUTE,
	SELECTED_ATTRIBUTE,
	VirtualizeWaterfall,
} from "./VirtualizeWaterfall"
import { WaterfallRow, type WaterfallRowEvents } from "./WaterfallRow"

// The Waterfall tab of the trace detail page (Effect UI), as `../../traces/waterfall`: the span
// tree as virtualized rows with depth controls and the span search. The page owns the selection: a click asks for it
// (`SelectedSpan`), and a new `selectedSpanId` opens that span's ancestors without undoing the
// user's own toggles.

export const WaterfallProps = Schema.Struct({
	/** Give each set of depth controls distinct tooltip targets when comparing traces. */
	idPrefix: Schema.optional(Schema.String),
	rootSpans: Schema.Array(SpanNodeData),
	totalDurationMs: Schema.Number,
	traceStartTime: Schema.String,
	selectedSpanId: Schema.NullOr(Schema.String),
	/** Lays every shown row out at this height before the browser measures, so a small trace server-renders whole. */
	initialRowHeight: Schema.optional(Schema.Number),
	/** Shows the span search over the rows, as the timeline does. */
	hasSearch: Schema.optional(Schema.Boolean),
})
export type WaterfallProps = typeof WaterfallProps.Type

export const WaterfallModel = Schema.Struct({
	/** Span ids whose children show. */
	expanded: Schema.Array(Schema.String),
	/** The selection the expansion has caught up with. */
	selectedSpanId: Schema.NullOr(Schema.String),
	virtualRows: Schema.Array(VirtualRow),
	totalSize: Schema.Number,
	searchQuery: Schema.String,
	/** 1-based current search match; 0 = none active. */
	matchCursor: Schema.Number,
	/** Counts the steps onto a match: stepping onto the same one again scrolls back to it. */
	focusStep: Schema.Number,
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
	ChangedSearch: { query: Schema.String },
	ClickedClearSearch: {},
	PressedSearchKey: { key: Schema.String, isShift: Schema.Boolean },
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

const ROW_EVENTS: WaterfallRowEvents<WaterfallMessage> = {
	clickedToggle: (spanId) => WaterfallMessage.ClickedToggle({ spanId }),
	clickedRow: (spanId) => WaterfallMessage.ClickedRow({ spanId }),
}

const Header = (h: Html.H<WaterfallMessage>, shown: number, total: number, idPrefix = "waterfall") =>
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
					`${idPrefix}-depth-0`,
					`${idPrefix}-depth-1`,
					`${idPrefix}-depth-2`,
					`${idPrefix}-depth-3`,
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
	search: RowSearch,
) => {
	const ctx: RowContext = { totalDurationMs, traceStartTime, isExpanded, isSelected, search }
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

/** `expanded` plus the folded ancestors of `spanId`, so its row shows. */
const revealed = (
	rootSpans: ReadonlyArray<SpanNodeData>,
	expanded: ReadonlyArray<string>,
	spanId: string,
): ReadonlyArray<string> => {
	const current = new Set(expanded)
	const missing = Arr.filter(
		[...collectAncestorIds(toSpanNodes(rootSpans), spanId)],
		(id) => !current.has(id),
	)
	return missing.length === 0 ? expanded : [...expanded, ...missing]
}

const rowSearchOf = (isSearching: boolean, isMatched: boolean, isCurrent: boolean): RowSearch =>
	!isSearching ? "none" : isCurrent ? "current" : isMatched ? "matched" : "dimmed"

/** The waterfall: `Waterfall(h, { props, onEmit: { SelectedSpan } })`. */
export const Waterfall = WaterfallDef.make({
	init: ({ props }) => {
		const expanded = [
			...computeDefaultExpandedSpanIds(
				toSpanNodes(props.rootSpans),
				props.selectedSpanId === null ? {} : { keepVisibleSpanId: props.selectedSpanId },
			),
		]
		const height = props.initialRowHeight ?? 0
		const rows = height === 0 ? [] : flatTreeOf(props.rootSpans, expanded).rows
		return {
			expanded,
			selectedSpanId: props.selectedSpanId,
			virtualRows: Arr.map(rows, (_, index) => ({ index, start: Num.multiply(index, height) })),
			totalSize: Num.multiply(rows.length, height),
			searchQuery: "",
			matchCursor: 0,
			focusStep: 0,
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
			$.evolve({ expanded: withExpanded(collectAllCollapsibleIds(toSpanNodes($.props.rootSpans))) }),
		ChangedVirtualWindow: ($, { rows, totalSize }) => $.evolve({ virtualRows: rows, totalSize }),
		// A selection made after mount: union its ancestors into the expanded set.
		ChangedSelection: ($, { spanId }) => {
			if (spanId === $.model.selectedSpanId) return $.model
			if (spanId === null) return $.evolve({ selectedSpanId: null })
			return $.evolve({
				selectedSpanId: spanId,
				expanded: (expanded) => revealed($.props.rootSpans, expanded, spanId),
			})
		},
		// A new query starts the stepping over.
		ChangedSearch: ($, { query }) => $.evolve({ searchQuery: query, matchCursor: 0 }),
		ClickedClearSearch: ($) => $.evolve({ searchQuery: "", matchCursor: 0 }),
		PressedSearchKey: ($, { key, isShift }) => {
			if (key === "Escape") return $.evolve({ searchQuery: "", matchCursor: 0 })
			if (key !== "Enter") return $.model
			// Enter / Shift+Enter: step through the trace's matches, opening a folded one's parents.
			const matches = searchSpans($.props.rootSpans, $.model.searchQuery)
			const next = stepMatchCursor($.model.matchCursor, matches.ids.length, isShift)
			return Option.match(matchAt(matches, next), {
				onNone: () => $.model,
				onSome: (spanId) =>
					$.evolve({
						matchCursor: next,
						focusStep: Num.increment($.model.focusStep),
						expanded: (expanded) => revealed($.props.rootSpans, expanded, spanId),
					}),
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
		const total = totalSpans(props.rootSpans)
		const hasSearch = props.hasSearch === true
		const isSearching = hasSearch && Str.trim(model.searchQuery) !== ""
		const matches = searchSpans(props.rootSpans, isSearching ? model.searchQuery : "")
		// A trace read again may hold fewer matches than the cursor counted.
		const matchCursor = Num.ReducerMin.combine(model.matchCursor, matches.ids.length)
		const current = Option.getOrElse(matchAt(matches, matchCursor), () => "")
		return VStack(h, { className: "h-full overflow-hidden rounded-md border" }).children(
			hasSearch &&
				SpanSearchBar(
					h,
					{
						searchQuery: model.searchQuery,
						matchCursor,
						matchCount: matches.ids.length,
						totalCount: total,
					},
					{
						changedSearch: (query) => WaterfallMessage.ChangedSearch({ query }),
						pressedSearchKey: (key, isShift) =>
							WaterfallMessage.PressedSearchKey({ key, isShift }),
						clickedClearSearch: WaterfallMessage.ClickedClearSearch(),
					},
				),
			Header(h, flat.length, total, props.idPrefix),
			h.div
				.attrs({
					class: "flex-1 min-h-0 overflow-auto",
					[`data-${KEYS_ATTRIBUTE}`]: keys,
					[`data-${SELECTED_ATTRIBUTE}`]: props.selectedSpanId ?? "",
					[`data-${FOCUS_ATTRIBUTE}`]: focusValue(current, model.focusStep),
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
												rowSearchOf(
													isSearching,
													matches.set.has(row.node.spanId),
													current === row.node.spanId,
												),
											),
										]
							}),
						),
				),
		)
	},
})
