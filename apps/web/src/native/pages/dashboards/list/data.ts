/** The dashboards list's rows and what the toolbar does to them: search, tags, scope and sort. */
import type { DashboardDocument } from "@maple/domain/http"
import type { DashboardRow } from "@maple/web-data/collections/dashboards"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Array as Arr, Option, Order, Schema, String as Str } from "effect"
import { rowToDocument } from "../../../../data/collections/dashboards"
import {
	dashboardDomains,
	type DashboardSortOption,
	isDashboardSortOption,
	readsFromLabel,
} from "../../../../page/dashboards/kit/summary"
import type { DashboardsSearch } from "../../../../route/search"

export type Search = typeof DashboardsSearch.Type

/** What the row's icon says the dashboard reads. */
export const Glyph = Schema.Literals([
	"GridIcon",
	"PulseIcon",
	"TextWrapIcon",
	"CircleWarningIcon",
	"ChartBarIcon",
	"CodeIcon",
	"FileIcon",
])
export type Glyph = typeof Glyph.Type

/** One decoded dashboard, reduced to what a row, the filters and the header readout read. */
export const ListDashboard = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	tags: Schema.Array(Schema.String),
	widgetCount: Schema.Number,
	readsShort: Schema.String,
	readsFull: Schema.String,
	glyph: Glyph,
	createdAt: Schema.String,
	updatedAt: Schema.String,
})
export type ListDashboard = typeof ListDashboard.Type

export const Scope = Schema.Literals(["all", "favorites"])
export type Scope = typeof Scope.Type

/** What a Grafana import changed, shown before opening the new dashboard. */
export const ImportReport = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	warnings: Schema.Array(Schema.String),
	panels: Schema.Number,
	converted: Schema.Number,
})
export type ImportReport = typeof ImportReport.Type

/** "Untitled dashboard" for a blank name. */
export const displayName = (name: string | undefined): string =>
	name !== undefined && Str.trim(name) !== "" ? name : "Untitled dashboard"

/** Name, description or tag contains the query. */
export const dashboardMatches = (dashboard: ListDashboard, query: string): boolean => {
	const needle = Str.toLowerCase(Str.trim(query))
	if (needle.length === 0) return true
	const has = (text: string) => Str.includes(needle)(Str.toLowerCase(text))
	return (
		has(dashboard.name) ||
		(dashboard.description !== null && has(dashboard.description)) ||
		Arr.some(dashboard.tags, has)
	)
}

export const collectTags = (dashboards: ReadonlyArray<ListDashboard>): ReadonlyArray<string> =>
	Arr.sort(Arr.dedupe(Arr.flatMap(dashboards, (dashboard) => dashboard.tags)), Str.Order)

export const matchesTags = (dashboard: ListDashboard, tags: ReadonlyArray<string>): boolean =>
	Arr.every(tags, (tag) => dashboard.tags.includes(tag))

export const sortDashboards = (
	dashboards: ReadonlyArray<ListDashboard>,
	sort: DashboardSortOption,
): ReadonlyArray<ListDashboard> =>
	Arr.sort(dashboards, (a: ListDashboard, b: ListDashboard) => {
		switch (sort) {
			case "name-asc":
				return Str.localeCompare(b.name)(a.name)
			case "name-desc":
				return Str.localeCompare(a.name)(b.name)
			case "created":
				return Order.Number(toEpochMs(b.createdAt), toEpochMs(a.createdAt))
			case "widgets":
				return Order.Number(b.widgetCount, a.widgetCount)
			case "updated":
				return Order.Number(toEpochMs(b.updatedAt), toEpochMs(a.updatedAt))
		}
	})

export const queryOf = (search: Search): string => search.q ?? ""
export const scopeOf = (search: Search): Scope => search.scope ?? "all"
export const tagsOf = (search: Search): ReadonlyArray<string> => search.tags ?? []

/** The URL's sort, else the stored default, else "updated". */
export const sortOf = (search: Search, storedSort: string): DashboardSortOption =>
	search.sort ?? (isDashboardSortOption(storedSort) ? storedSort : "updated")

export const isFilteringOf = (search: Search): boolean =>
	Str.trim(queryOf(search)).length > 0 || tagsOf(search).length > 0

export type ListSections = Readonly<{
	favorited: ReadonlyArray<ListDashboard>
	others: ReadonlyArray<ListDashboard>
	matched: number
	scoped: number
}>

export type Arrangement = Readonly<{
	search: Search
	favorites: ReadonlyArray<string>
	storedSort: string
}>

/** Search and tags, then scope, then the chosen sort. */
export const sectionsOf = (
	arrangement: Arrangement,
	dashboards: ReadonlyArray<ListDashboard>,
): ListSections => {
	const { search, favorites } = arrangement
	const scope = scopeOf(search)
	const isFavorite = (dashboard: ListDashboard) => favorites.includes(dashboard.id)
	const searched = Arr.filter(
		dashboards,
		(dashboard) => dashboardMatches(dashboard, queryOf(search)) && matchesTags(dashboard, tagsOf(search)),
	)
	const inScope = scope === "favorites" ? Arr.filter(searched, isFavorite) : searched
	const sorted = sortDashboards(inScope, sortOf(search, arrangement.storedSort))
	return {
		favorited: Arr.filter(sorted, isFavorite),
		others: scope === "favorites" ? [] : Arr.filter(sorted, (dashboard) => !isFavorite(dashboard)),
		matched: searched.length,
		scoped: inScope.length,
	}
}

const glyphOf = (document: DashboardDocument): Glyph => {
	if (document.widgets.length === 0) return "GridIcon"
	switch (dashboardDomains(document)[0]) {
		case "Traces":
			return "PulseIcon"
		case "Logs":
			return "TextWrapIcon"
		case "Errors":
			return "CircleWarningIcon"
		case "Metrics":
			return "ChartBarIcon"
		case "Raw SQL":
			return "CodeIcon"
		default:
			return "FileIcon"
	}
}

export const toListDashboard = (document: DashboardDocument): ListDashboard => {
	const reads = readsFromLabel(document)
	return {
		id: document.id,
		name: document.name,
		description: document.description ?? null,
		tags: document.tags ?? [],
		widgetCount: document.widgets.length,
		readsShort: reads.short,
		readsFull: reads.full,
		glyph: glyphOf(document),
		createdAt: document.createdAt,
		updatedAt: document.updatedAt,
	}
}

const byUpdatedDesc = Order.flip(Order.mapInput(Order.String, (row: DashboardRow) => row.updated_at))

/** Newest-updated first; an undecodable payload drops its row. */
export const deriveDashboardsList = (rows: ReadonlyArray<DashboardRow>): ReadonlyArray<ListDashboard> =>
	Arr.flatMap(Arr.sort(rows, byUpdatedDesc), (row: DashboardRow) =>
		Option.toArray(Option.map(rowToDocument(row), toListDashboard)),
	)
