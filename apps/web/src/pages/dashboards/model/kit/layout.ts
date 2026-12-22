import {
	containerKeyFor,
	containerKeyOf,
	type DashboardDocument,
	findNextPosition,
	type SectionTarget,
	withSectionTarget,
} from "@maple/domain/http"
import { groupWidgetsByContainer } from "@maple/widgets/dashboard"
import type { DocumentFields } from "./store"
import { Number as Num, Array as Arr, String as Str, Option, Order } from "effect"

type Widget = DashboardDocument["widgets"][number]

type Section = NonNullable<DashboardDocument["sections"]>[number]

type Sectioned = Pick<DashboardDocument, "widgets" | "sections">

/** The widgets sharing one grid, as drawn (a vanished group's tiles are root). */
export const widgetsInContainer = (document: Sectioned, target: SectionTarget): ReadonlyArray<Widget> =>
	groupWidgetsByContainer(document).get(containerKeyFor(target)) ?? []

/** The grid a widget draws in: its container, or the root when that container is gone. */
const drawnKeyOf = (sections: ReadonlyArray<Section>) => {
	const keys = new Set(
		Arr.flatMap(sections, (section) =>
			Arr.map(section.tabs, (tab) => containerKeyFor({ sectionId: section.id, tabId: tab.id })),
		),
	)
	return (widget: Widget): string => {
		const key = containerKeyOf(widget)
		return keys.has(key) ? key : containerKeyFor(null)
	}
}

/** Root first, then sections and tabs in order; a vanished container ranks as root. */
const containerRank = (widget: Widget, sections: ReadonlyArray<Section>): number => {
	if (widget.sectionId === undefined || widget.tabId === undefined) return -1
	const rank = Option.flatMap(
		Arr.findFirstIndex(sections, (section) => section.id === widget.sectionId),
		(sectionIndex) =>
			Option.map(
				Option.flatMap(Arr.get(sections, sectionIndex), (section) =>
					Arr.findFirstIndex(section.tabs, (tab) => tab.id === widget.tabId),
				),
				(tabIndex) => Num.sum(Num.multiply(sectionIndex, 1000), tabIndex),
			),
	)
	return Option.getOrElse(rank, () => -1)
}

/** Array order matches visual order, container first. */
export const sortWidgetsForLayout = (
	widgets: ReadonlyArray<Widget>,
	sections: ReadonlyArray<Section>,
): ReadonlyArray<Widget> =>
	Arr.sort(
		widgets,
		Order.combineAll([
			Order.mapInput(Order.Number, (widget: Widget) => containerRank(widget, sections)),
			Order.mapInput(Order.Number, (widget: Widget) => widget.layout.y),
			Order.mapInput(Order.Number, (widget: Widget) => widget.layout.x),
		]),
	)

export type LayoutChange = Readonly<{ i: string; x: number; y: number; w: number; h: number }>

/** The changed boxes written in, the widgets re-sorted; unchanged is `null`. */
export const withLayouts = (
	document: DashboardDocument,
	layouts: ReadonlyArray<LayoutChange>,
	nowIso: DashboardDocument["updatedAt"],
): DocumentFields | null => {
	const changed = Arr.some(document.widgets, (widget) =>
		Option.exists(
			Arr.findFirst(layouts, (item) => item.i === widget.id),
			(layout) =>
				widget.layout.x !== layout.x ||
				widget.layout.y !== layout.y ||
				widget.layout.w !== layout.w ||
				widget.layout.h !== layout.h,
		),
	)
	if (!changed) return null
	const widgets = Arr.map(document.widgets, (widget) =>
		Option.match(
			Arr.findFirst(layouts, (item) => item.i === widget.id),
			{
				onNone: () => widget,
				onSome: (layout) => ({
					...widget,
					layout: { ...widget.layout, x: layout.x, y: layout.y, w: layout.w, h: layout.h },
				}),
			},
		),
	)
	return {
		...document,
		widgets: sortWidgetsForLayout(widgets, document.sections ?? []),
		updatedAt: nowIso,
	}
}

/**
 * A drop can undo a saved edit before its echo reaches the local collection. Even when the boxes
 * match that stale row, submit the versioned write so a conflict retries against the newer row.
 */
export const commitLayouts = (
	document: DashboardDocument,
	layouts: ReadonlyArray<LayoutChange>,
	nowIso: DashboardDocument["updatedAt"],
): DocumentFields => {
	const updated = withLayouts(document, layouts, nowIso)
	if (updated !== null) return updated
	return Arr.some(document.widgets, (widget) => Arr.some(layouts, (layout) => layout.i === widget.id))
		? { ...document, updatedAt: nowIso }
		: document
}

export const withoutWidget = (
	document: DashboardDocument,
	widgetId: string,
	nowIso: DashboardDocument["updatedAt"],
): DocumentFields => ({
	...document,
	widgets: Arr.filter(document.widgets, (widget) => widget.id !== widgetId),
	updatedAt: nowIso,
})

/** A copy beside its source, in the same container, under a fresh id. */
export const withClone = (
	document: DashboardDocument,
	widgetId: string,
	newId: string,
	nowIso: DashboardDocument["updatedAt"],
): DocumentFields => {
	const found = Arr.findFirst(document.widgets, (widget) => widget.id === widgetId)
	if (Option.isNone(found)) return document
	const source = found.value
	// The copy lands where its source draws: a source in a vanished group draws (and copies) as root.
	const isDrawnInGroup =
		source.sectionId !== undefined &&
		source.tabId !== undefined &&
		drawnKeyOf(document.sections ?? [])(source) !== containerKeyFor(null)
	const target: SectionTarget =
		isDrawnInGroup && source.sectionId !== undefined && source.tabId !== undefined
			? { sectionId: source.sectionId, tabId: source.tabId }
			: null
	const position = findNextPosition(widgetsInContainer(document, target), source.layout.w)
	const placed: Widget = {
		id: newId,
		visualization: source.visualization,
		dataSource: structuredClone(source.dataSource),
		display: structuredClone(source.display),
		layout: {
			...position,
			w: source.layout.w,
			h: source.layout.h,
			minW: source.layout.minW ?? 2,
			minH: source.layout.minH ?? 2,
		},
		...Option.match(Option.fromUndefinedOr(source.timeRange), {
			onNone: () => undefined,
			onSome: (timeRange) => ({ timeRange }),
		}),
	}
	return {
		...document,
		widgets: [...document.widgets, withSectionTarget(placed, target)],
		updatedAt: nowIso,
	}
}

/** The next free slot for its default size, in the grid it is dropped into. */
export const withAddedWidget = (
	document: DashboardDocument,
	widget: Omit<Widget, "layout"> & { readonly layout: Omit<Widget["layout"], "x" | "y"> },
	nowIso: DashboardDocument["updatedAt"],
	target: SectionTarget = null,
): DocumentFields => {
	const position = findNextPosition(widgetsInContainer(document, target), widget.layout.w)
	const placed: Widget = withSectionTarget({ ...widget, layout: { ...position, ...widget.layout } }, target)
	return { ...document, widgets: [...document.widgets, placed], updatedAt: nowIso }
}

/** Wall clock and a random suffix. */
export const generateWidgetId = (nowMs: number, random: number): string =>
	`${nowMs}-${Str.slice(2, 9)(random.toString(36))}`

/** The editable canvas's width in columns. */
const CANONICAL_COLS = 12

type Flow = Readonly<{
	x: number
	y: number
	rowHeight: number
	placed: ReadonlyArray<readonly [Widget, Widget]>
}>

/** One container re-flowed from (0, 0): left to right in reading order, wrapping at the canvas width. */
const flowContainer = (bucket: ReadonlyArray<Widget>): Flow["placed"] =>
	Arr.reduce<Widget, Flow>(bucket, { x: 0, y: 0, rowHeight: 0, placed: [] }, (flow, widget) => {
		const { w, h } = widget.layout
		const wraps = Num.sum(flow.x, w) > CANONICAL_COLS
		const x = wraps ? 0 : flow.x
		const y = wraps ? Num.sum(flow.y, flow.rowHeight) : flow.y
		return {
			x: Num.sum(x, w),
			y,
			rowHeight: wraps ? h : Num.ReducerMax.combine(flow.rowHeight, h),
			placed: [...flow.placed, [widget, { ...widget, layout: { ...widget.layout, x, y } }]],
		}
	}).placed

/**
 * Every container re-flowed on its own, in the board's sorted order. Keyed by the widget object, not
 * its id: stored ids are not validated unique.
 */
export const autoLaidOut = (
	widgets: ReadonlyArray<Widget>,
	sections: ReadonlyArray<Section>,
): ReadonlyArray<Widget> => {
	const sorted = sortWidgetsForLayout(widgets, sections)
	const keyOf = drawnKeyOf(sections)
	const keys = [...new Set(Arr.map(sorted, keyOf))]
	const placed = new Map(
		Arr.flatMap(keys, (key) => flowContainer(Arr.filter(sorted, (widget) => keyOf(widget) === key))),
	)
	return Arr.map(sorted, (widget) => placed.get(widget) ?? widget)
}
