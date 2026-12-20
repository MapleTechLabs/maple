import type { DashboardDocument, DashboardVersionChangeKind } from "@maple/domain/http"
import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"

type Widget = DashboardDocument["widgets"][number]

interface ChangeSummary {
	readonly kind: DashboardVersionChangeKind
	readonly summary: string
}

const widgetTitle = (widget: Widget): string =>
	Str.trim(widget.display.title ?? "") || widget.visualization || "widget"

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

// `undefined` encodes to none, so two absent values still compare equal.
const sameJson = (a: unknown, b: unknown): boolean =>
	Option.getOrUndefined(encodeJsonOption(a)) === Option.getOrUndefined(encodeJsonOption(b))

// Section membership counts as layout: `layout.x/y` are relative to whichever
// container the widget names, so moving a tile between groups genuinely is a
// repositioning and "Layout changed" is the honest summary for it. Deliberately
// not its own change kind — the history panel renders a line of prose, not a
// structural diff.
const layoutEqual = (a: Widget, b: Widget): boolean =>
	a.layout.x === b.layout.x &&
	a.layout.y === b.layout.y &&
	a.layout.w === b.layout.w &&
	a.layout.h === b.layout.h &&
	a.sectionId === b.sectionId &&
	a.tabId === b.tabId

const widgetContentEqual = (a: Widget, b: Widget): boolean =>
	a.visualization === b.visualization &&
	sameJson(a.dataSource, b.dataSource) &&
	sameJson(a.display, b.display)

export const summarizeDashboardChange = (
	prev: DashboardDocument | null,
	next: DashboardDocument,
): ChangeSummary => {
	if (prev === null) {
		return { kind: "created", summary: "Dashboard created" }
	}

	const kinds = new Set<DashboardVersionChangeKind>()
	let detail: string | null = null

	if (prev.name !== next.name) {
		kinds.add("renamed")
		detail = `Renamed to "${next.name}"`
	}

	if ((prev.description ?? "") !== (next.description ?? "")) {
		kinds.add("description_changed")
		detail = detail ?? "Description updated"
	}

	if (!sameJson(prev.tags ?? [], next.tags ?? [])) {
		kinds.add("tags_changed")
		detail = detail ?? "Tags updated"
	}

	if (!sameJson(prev.timeRange, next.timeRange)) {
		kinds.add("time_range_changed")
		const value = next.timeRange.type === "relative" ? next.timeRange.value : "absolute range"
		detail = detail ?? `Time range set to ${value}`
	}

	if (!sameJson(prev.variables ?? [], next.variables ?? [])) {
		kinds.add("variables_changed")
		detail = detail ?? "Variables updated"
	}

	if ((prev.refreshIntervalSeconds ?? 0) !== (next.refreshIntervalSeconds ?? 0)) {
		kinds.add("refresh_interval_changed")
		const seconds = next.refreshIntervalSeconds ?? 0
		detail = detail ?? (seconds === 0 ? "Auto-refresh turned off" : `Auto-refresh set to ${seconds}s`)
	}

	const prevSections = prev.sections ?? []
	const nextSections = next.sections ?? []
	if (!sameJson(prevSections, nextSections)) {
		const prevSectionIds = new Set(Arr.map(prevSections, (section) => section.id))
		const nextSectionIds = new Set(Arr.map(nextSections, (section) => section.id))
		const addedSections = Arr.filter(nextSections, (section) => !prevSectionIds.has(section.id))
		const removedSections = Arr.filter(prevSections, (section) => !nextSectionIds.has(section.id))

		if (addedSections.length > 0) {
			kinds.add("section_added")
			detail =
				detail ??
				(addedSections.length === 1 && addedSections[0] !== undefined
					? `Added group "${addedSections[0].title}"`
					: `Added ${addedSections.length} groups`)
		}
		if (removedSections.length > 0) {
			kinds.add("section_removed")
			detail =
				detail ??
				(removedSections.length === 1 && removedSections[0] !== undefined
					? `Removed group "${removedSections[0].title}"`
					: `Removed ${removedSections.length} groups`)
		}
		// Renames, tab edits, reordering and the stored collapse default all land
		// here — one kind, because the panel shows a summary line either way.
		if (addedSections.length === 0 && removedSections.length === 0) {
			kinds.add("section_updated")
			detail = detail ?? "Groups updated"
		}
	}

	const prevById = new Map(Arr.map(prev.widgets, (w) => [w.id, w] as const))
	const nextById = new Map(Arr.map(next.widgets, (w) => [w.id, w] as const))

	const added = Arr.filter(next.widgets, (w) => !prevById.has(w.id))
	const removed = Arr.filter(prev.widgets, (w) => !nextById.has(w.id))

	if (added.length > 0) {
		kinds.add("widget_added")
		detail =
			detail ??
			(added.length === 1 && added[0] !== undefined
				? `Added "${widgetTitle(added[0])}"`
				: `Added ${added.length} widgets`)
	}

	if (removed.length > 0) {
		kinds.add("widget_removed")
		detail =
			detail ??
			(removed.length === 1 && removed[0] !== undefined
				? `Removed "${widgetTitle(removed[0])}"`
				: `Removed ${removed.length} widgets`)
	}

	let contentChanged: Widget | null = null
	let contentChangedCount = 0
	let layoutChanged = false

	for (const nextWidget of next.widgets) {
		const prevWidget = prevById.get(nextWidget.id)
		if (!prevWidget) continue
		if (!widgetContentEqual(prevWidget, nextWidget)) {
			contentChanged = contentChanged ?? nextWidget
			contentChangedCount = Num.increment(contentChangedCount)
		}
		if (!layoutEqual(prevWidget, nextWidget)) {
			layoutChanged = true
		}
	}

	if (contentChanged) {
		kinds.add("widget_updated")
		detail =
			detail ??
			(contentChangedCount === 1
				? `Updated "${widgetTitle(contentChanged)}"`
				: `Updated ${contentChangedCount} widgets`)
	}

	if (layoutChanged) {
		kinds.add("layout_changed")
		detail = detail ?? "Layout changed"
	}

	const [kind] = kinds
	if (kind === undefined) {
		return { kind: "multiple", summary: "No changes" }
	}

	if (kinds.size > 1) {
		return { kind: "multiple", summary: "Multiple changes" }
	}

	return { kind, summary: detail ?? "Updated" }
}
