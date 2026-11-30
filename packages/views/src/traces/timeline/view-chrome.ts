import { colorByFromId, colorByLabel, DEFAULT_COLOR_BY } from "../color-by"
import { viewportBounds } from "../clamp-viewport"
import { MINIMAP_HEIGHT, TIME_AXIS_HEIGHT } from "../trace-timeline-types"
import { countLabel, formatDurationAtStep } from "@maple/ui/lib/format"
import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { createLazy, type Html, type HtmlBuilder } from "foldkit/html"
import { bareInput } from "@maple/views/ui/bare-input"
import { button } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import { iconButton } from "@maple/views/ui/icon-button"
import * as SelectView from "@maple/views/ui/select-view"
import type { SpanNodeData } from "@maple/views/traces/trace-data"
import { depthControls } from "../depth-controls"
import { collectMinimapSpans } from "./layout"
import { Message } from "./message"
import type { Model } from "./model"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { layer } from "@maple/views/ui/layer"
import { hstack } from "@maple/views/ui/stack"

// The Timeline's chrome: the search, the toolbar with the depth controls, the fit button and the
// color-by picker, the minimap and the time axis.

type H = HtmlBuilder<Message>

export const searchBar = (h: H, model: Model, matchCount: number, totalCount: number): Html =>
	hstack(
		h,
		{ gap: "2", align: "center", className: "border-b border-border bg-surface-faint px-3 py-1.5" },
		[
			icon(h, "MagnifierIcon", { size: 14, className: "text-muted-foreground shrink-0" }),
			bareInput(h, {
				className:
					"flex-1 font-mono text-xs text-foreground placeholder:text-foreground-subtle pointer-coarse:text-base",
				attributes: [
					h.Placeholder("Search spans…"),
					h.Type("text"),
					h.Value(model.searchQuery),
					h.OnInput((query) => Message.ChangedSearch({ query })),
					h.OnKeyDownPreventDefault((key, modifiers) =>
						(key === "Enter" && matchCount > 0) || key === "Escape"
							? Option.some(Message.PressedSearchKey({ key, isShift: modifiers.shiftKey }))
							: Option.none(),
					),
				],
			}),
			...(model.searchQuery === ""
				? []
				: [
						typography(
							h,
							{ size: "3xs", tone: "muted", mono: true, numeric: true, className: "shrink-0" },
							[
								model.matchCursor > 0
									? `${model.matchCursor}/${matchCount}`
									: `${matchCount} of ${totalCount}`,
							],
						),
						iconButton(
							h,
							{
								label: "Clear search",
								size: "icon-2xs",
								hasTooltip: false,
								className: typographyClass({
									tone: "muted",
									hoverTone: "foreground",
									className: "shrink-0",
								}),
								attributes: [h.OnClick(Message.ClickedClearSearch())],
							},
							[icon(h, "XmarkIcon", { size: 12 })],
						),
					]),
		],
	)

type AttributeKey = Readonly<{ kind: "spanAttribute" | "resourceAttribute"; key: string; count: number }>

const MAX_KEYS_PER_SOURCE = 20

const countKeys = (
	spans: ReadonlyArray<SpanNodeData>,
	read: (span: SpanNodeData) => Readonly<Record<string, string>>,
) => {
	const counts = new Map<string, number>()
	// The trace query projects fixed keys as "" when a span lacks them; only real values count.
	const visit = (span: SpanNodeData): void => {
		Arr.forEach(Rec.toEntries(read(span)), ([key, value]) => {
			if (value !== "") counts.set(key, (counts.get(key) ?? 0) + 1)
		})
		Arr.forEach(span.children, visit)
	}
	Arr.forEach(spans, visit)
	return [...counts.entries()]
		.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : Str.localeCompare(b[0])(a[0])))
		.slice(0, MAX_KEYS_PER_SOURCE)
}

/** The trace's commonest span and resource attribute keys, 20 of each. */
export const attributeKeys = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<AttributeKey> => [
	...Arr.map(
		countKeys(rootSpans, (span) => span.spanAttributes),
		([key, count]) => ({
			kind: "spanAttribute" as const,
			key,
			count,
		}),
	),
	...Arr.map(
		countKeys(rootSpans, (span) => span.resourceAttributes),
		([key, count]) => ({
			kind: "resourceAttribute" as const,
			key,
			count,
		}),
	),
]

const PRESETS = ["preset:service", "preset:spanKind", "preset:statusCode"] as const

/** The color-by groups: presets, then the trace's span and resource attribute keys. */
const colorByEntriesCache = new WeakMap<ReadonlyArray<SpanNodeData>, ReadonlyArray<SelectView.SelectEntry>>()

/** The picker's entries, built once per trace: walking every span's attributes on each render is costly. */
const colorByEntries = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<SelectView.SelectEntry> => {
	const cached = colorByEntriesCache.get(rootSpans)
	if (cached !== undefined) return cached
	const entries = buildColorByEntries(rootSpans)
	colorByEntriesCache.set(rootSpans, entries)
	return entries
}

const buildColorByEntries = (
	rootSpans: ReadonlyArray<SpanNodeData>,
): ReadonlyArray<SelectView.SelectEntry> => {
	const keys = attributeKeys(rootSpans)
	const group = (label: string, kind: AttributeKey["kind"]): ReadonlyArray<SelectView.SelectEntry> => {
		const items = Arr.filter(keys, (key) => key.kind === kind)
		return items.length === 0
			? []
			: [
					{ _tag: "Separator" },
					{
						_tag: "Group",
						label,
						isSelectLabel: true,
						items: Arr.map(items, (key) => ({
							value: `${kind === "spanAttribute" ? "span" : "resource"}:${key.key}`,
							label: key.key,
							title: countLabel(key.count, "span"),
						})),
					},
				]
	}
	return [
		{
			_tag: "Group",
			label: "Presets",
			isSelectLabel: true,
			items: Arr.map(PRESETS, (id) => ({
				value: id,
				label: colorByLabel(colorByFromId(id) ?? DEFAULT_COLOR_BY),
			})),
		},
		...group("Span attributes", "spanAttribute"),
		...group("Resource attributes", "resourceAttribute"),
	]
}

/** A small Select whose trigger reads "Color: Service". */
const colorByPicker = (h: H, model: Model): Html =>
	h.submodel({
		slotId: model.colorBySelect.id,
		model: model.colorBySelect,
		view: SelectView.view,
		viewInputs: {
			entries: colorByEntries(model.rootSpans),
			size: "sm",
			labelledBy: SelectView.selectLabelId(model.colorBySelect.id),
			className: "h-5 min-w-0 text-3xs gap-1 px-2 py-0 rounded-md",
			leading: [typography(h, { tone: "muted" }, ["Color:"])],
			renderValue: (value) => [colorByLabel(colorByFromId(value) ?? DEFAULT_COLOR_BY)],
			renderItem: (option) =>
				Str.startsWith("span:")(option.value)
					? [typography(h, { mono: true }, [option.label])]
					: Str.startsWith("resource:")(option.value)
						? [
								h.span([h.Class("text-muted-foreground mr-1")], ["R:"]),
								typography(h, { mono: true }, [option.label]),
							]
						: [option.label],
			toView: (parts) => h.span([h.Class("contents")], parts),
		},
		toParentMessage: (message) => Message.GotColorBySelectMessage({ message }),
	})

export type ToolbarIds = Readonly<{
	depth: readonly [string, string, string, string]
	fit: string
	skew: string
	colorBy: string
}>

export const toolbar = (h: H, model: Model, visibleSpanCount: number, ids: ToolbarIds): Html =>
	hstack(
		h,
		{
			gap: "2",
			align: "center",
			className: "border-b border-border bg-surface-sunken px-3 py-1.5 shrink-0",
		},
		[
			depthControls(h, {
				onCollapseOneLevel: Message.ClickedCollapseOneLevel(),
				onExpandOneLevel: Message.ClickedExpandOneLevel(),
				onCollapseAll: Message.ClickedCollapseAll(),
				onExpandAll: Message.ClickedExpandAll(),
				triggerIds: ids.depth,
				showShortcuts: true,
			}),
			button(
				h,
				{
					variant: "ghost",
					size: "sm",
					className: "h-5 w-5 p-0 pointer-coarse:size-7",
					slot: "tooltip-trigger",
					attributes: [
						h.AriaLabel("Fit trace to view"),
						h.DataAttribute("base-ui-tooltip-trigger", ""),
						h.Id(ids.fit),
						h.OnClick(Message.ClickedFit()),
					],
				},
				[icon(h, "AspectRatioIcon")],
			),
			hstack(
				h,
				{
					gap: "2",
					align: "center",
					shrink: true,
					className: "ml-auto text-3xs text-muted-foreground",
				},
				[
					...(visibleSpanCount < model.totalSpanCount
						? [
								typography(h, { numeric: true, className: "shrink-0" }, [
									String(visibleSpanCount),
									" of ",
									String(model.totalSpanCount),
									h.span([h.Class("hidden @min-[420px]/timeline:inline")], [" spans"]),
								]),
							]
						: []),
					...(model.skew === null
						? []
						: [
								hstack(
									h,
									{
										gap: "1",
										align: "center",
										as: "span",
										className: "shrink-0 cursor-default text-severity-warn",
										attributes: [
											h.DataAttribute("base-ui-tooltip-trigger", ""),
											h.DataAttribute("slot", "tooltip-trigger"),
											h.Id(ids.skew),
										],
									},
									[
										icon(h, "AlertWarningIcon", { size: 12 }),
										h.span([h.Class("hidden @min-[400px]/timeline:inline")], ["skew"]),
									],
								),
							]),
					colorByPicker(h, model),
				],
			),
		],
	)

/** One div per span: built only when the tree, bounds or colour scheme change, not per viewport. */
const silhouetteSlot = createLazy()

const silhouette = (
	h: H,
	rootSpans: Model["rootSpans"],
	traceStartMs: number,
	traceEndMs: number,
	colorBy: string,
): Html => {
	const { loMs: domainStartMs, durationMs: domainDuration } = viewportBounds(traceStartMs, traceEndMs)
	const { spans, maxDepth } = collectMinimapSpans(
		rootSpans,
		domainStartMs,
		domainDuration,
		colorByFromId(colorBy) ?? DEFAULT_COLOR_BY,
	)
	const pitch = Math.max(1, Math.min(4, Math.floor((MINIMAP_HEIGHT - 4) / (maxDepth + 1))))
	const rowH = Math.max(1, pitch - 1)
	return layer(
		h,
		{ attributes: [h.Style({ "padding-top": "2px", "padding-bottom": "2px" })] },
		Arr.map(spans, (span) =>
			h.div(
				[
					h.Attribute("class", "absolute"),
					h.Style({
						top: `${Math.min(2 + span.depth * pitch, MINIMAP_HEIGHT - rowH - 2)}px`,
						left: `${span.leftPercent}%`,
						width: `${Math.max(span.widthPercent, 0.2)}%`,
						height: `${rowH}px`,
						"background-color": span.bgColor,
					}),
				],
				[],
			),
		),
	)
}

/** The minimap at rest: the span silhouette, masks and the viewport rect. */
export const minimap = (h: H, model: Model): Html => {
	const { loMs: domainStartMs, durationMs: domainDuration } = viewportBounds(
		model.traceStartMs,
		model.traceEndMs,
	)
	const clampFrac = (value: number) => Math.max(0, Math.min(1, value))
	const start = clampFrac((model.viewport.startMs - domainStartMs) / domainDuration)
	const end = clampFrac((model.viewport.endMs - domainStartMs) / domainDuration)
	const leftPct = start * 100
	const widthPct = Math.min(Math.max((end - start) * 100, 0.5), 100 - leftPct)
	return h.div(
		[
			h.Class(
				"relative overflow-hidden border-b border-border bg-surface-faint cursor-crosshair select-none touch-none",
			),
			h.Style({ height: `${MINIMAP_HEIGHT}px` }),
			h.Title(
				"Drag to select a range · click to jump · drag the edges to resize · double-click to fit",
			),
			h.OnDoubleClick(Message.ClickedFit()),
		],
		[
			silhouetteSlot(silhouette, [
				h,
				model.rootSpans,
				model.traceStartMs,
				model.traceEndMs,
				model.colorBy,
			]),
			h.div(
				[
					h.Class("pointer-events-none absolute inset-y-0 left-0 bg-surface-well"),
					h.Style({ width: `${leftPct}%` }),
				],
				[],
			),
			h.div(
				[
					h.Class("pointer-events-none absolute inset-y-0 right-0 bg-surface-well"),
					h.Style({ left: `${leftPct + widthPct}%` }),
				],
				[],
			),
			h.div(
				[
					h.Class(
						"pointer-events-none absolute inset-y-0 border-x border-primary/70 bg-primary-a2",
					),
					h.Style({ display: "none" }),
				],
				[],
			),
			h.div(
				[
					h.Class("pointer-events-none absolute inset-y-0 left-0 w-px bg-foreground/40"),
					h.Style({ display: "none" }),
				],
				[
					h.span(
						[
							h.Class(
								"absolute top-0 whitespace-nowrap bg-surface-float backdrop-blur-sm px-1 font-mono text-4xs leading-3 text-muted-foreground",
							),
						],
						[],
					),
				],
			),
			h.div(
				[
					h.Class("pointer-events-none absolute inset-y-0 border-x-2 border-primary/60"),
					h.Style({ left: `${leftPct}%`, width: `${widthPct}%` }),
				],
				[],
			),
		],
	)
}

/** One tick of the ruler or the grid behind the rows, at its viewport percentage. */
export const tickLeft = (offset: number, model: Model): string => {
	const visible = model.viewport.endMs - model.viewport.startMs
	const vp0 = model.viewport.startMs - model.traceStartMs
	return `${((offset - vp0) / visible) * 100}%`
}

export const timeAxis = (h: H, model: Model, ticks: ReadonlyArray<number>, intervalMs: number): Html =>
	h.div(
		[h.AriaHidden(true), h.Class("relative h-full w-full"), h.Style({ height: `${TIME_AXIS_HEIGHT}px` })],
		Arr.map(ticks, (offset) =>
			h.span(
				[
					h.Attribute(
						"class",
						"pointer-events-none absolute bottom-1 -translate-x-1/2 whitespace-nowrap font-mono text-3xs font-medium text-muted-foreground",
					),
					h.Style({ left: tickLeft(offset, model) }),
				],
				[formatDurationAtStep(offset, intervalMs)],
			),
		),
	)
