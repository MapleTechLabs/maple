/** The Cost page's component: props, Model, reads, and what is derived from them. */
import { Html } from "effect/ui/html"
import { CostSourceSummary } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { CostSourceId } from "@maple/primitives"
import * as Chart from "@maple/views/charts/chart"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { CostSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	type CostWindowArgs,
	GetCostBreakdown,
	GetCostFacets,
	GetCostTimeseries,
	GetCostTotals,
	ListCostServiceLinks,
	ListCostSources,
	ResolveCostWindow,
} from "../../../queries/cost-page"
import { ReadSessionGrants } from "../../../queries/session-grants"
import type { PresetValue } from "../../../kit/time-controls"
import {
	facetFilters,
	groupByOf,
	hasSynced,
	perDimension,
	requestFilters,
	type Search,
	sortOf,
	wholeDaySearch,
} from "../shared/derive"
import { AddOpening, CostMessage } from "./messages"
import { LinkTarget } from "./link-dialog/target"
import { PickedStep } from "./add-source/PickStep"
import { latestValueOf as valueOf } from "../../../queries/result"

// `/cost`: what the org's cloud and AI accounts billed each day, by provider and service, next to its
// telemetry. Every member reads it; `integrations:manage` adds and removes sources and service
// links, `slos:manage` sets budgets.

export const CostProps = nativePageProps({ search: CostSearch })
export type CostProps = typeof CostProps.Type

export const COST_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [{ label: "Cloud cost", isPageHeading: true }]

export const DEFAULT_PRESET: PresetValue = "30d"

/** The keys that get their own series in the chart; the rest fold into "Other". */
export const SERIES_LIMIT = 8
/** The rows the table lists; a grouping by resource can hold many more. */
export const BREAKDOWN_LIMIT = 100
/** The values each rail section can offer, by cost. */
export const FACET_LIMIT = 100

export const THEME_TOKENS = BAR_CHART_TOKENS

/** The add-source dialog's step: the providers, a credential's form, a connection's step, the request. */
export const AddStep = Schema.Union([Schema.Literals(["pick", "request"]), PickedStep])
export type AddStep = typeof AddStep.Type

export const CostChartMode = Schema.Literals(["daily", "cumulative"])
export type CostChartMode = typeof CostChartMode.Type

export const CostModel = Schema.Struct({
	filterSections: FilterSectionsModel,
	chart: Chart.Model,
	/** Daily stacked bars or running cumulative stacked area. */
	chartMode: CostChartMode,
	/** Reload's count: the window reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The add-source dialog: open, on which step, and the opening it is (each restarts its step). */
	addOpen: Schema.Boolean,
	addStep: AddStep,
	addOpening: Schema.Number,
	/** Where it opened: Back from a step returns to the providers, a replace closes. */
	addOpenedOn: AddOpening,
	/** What the providers' search narrows them to; kept while the dialog moves between steps. */
	providerSearch: Schema.String,
	/** The source the remove confirm is about, as it was when Remove was clicked. */
	removeTarget: Schema.NullOr(CostSourceSummary),
	/** The remove confirm is open; the target stays while it closes. */
	removeOpen: Schema.Boolean,
	/** The sources removed since the list was read: their rows leave at once. */
	removedIds: Schema.Array(CostSourceId),
	/** The window's reads' generation: a removal starts a new one, so the removed cost leaves the page. */
	readGeneration: Schema.Number,
	linkOpen: Schema.Boolean,
	linkTarget: Schema.NullOr(LinkTarget),
	linkOpening: Schema.Number,
	/**
	 * A write in flight (a save in the dialog, a removal); `Settling`: it answered and the sources are
	 * being read again, so the list on show is the old one.
	 */
	sourceWrite: Schema.Literals(["Idle", "Saving", "Removing", "Settling"]),
})
export type CostModel = typeof CostModel.Type

export const ENTRY_MODEL = (filterSections: CostModel["filterSections"]): CostModel => ({
	filterSections,
	chart: Chart.init(),
	chartMode: "daily",
	refreshVersion: 0,
	isReloading: false,
	addOpen: false,
	addStep: "pick",
	addOpening: 0,
	addOpenedOn: "pick",
	providerSearch: "",
	removeTarget: null,
	removeOpen: false,
	removedIds: [],
	readGeneration: 0,
	linkOpen: false,
	linkTarget: null,
	linkOpening: 0,
	sourceWrite: "Idle",
})

/** The search as the page reads it: a range under a day reads as the default. */
export const searchOf = (props: CostProps): Search => wholeDaySearch(props.search)

type SourcesResult = AsyncResult.AsyncResult<
	{ readonly sources: ReadonlyArray<CostSourceSummary> },
	LoadFailure
>

/** The sources once read; null before. */
const sourcesAnswer = (sources: SourcesResult): ReadonlyArray<CostSourceSummary> | null =>
	Option.getOrNull(Option.map(AsyncResult.value(sources), (answer) => answer.sources))

/** The window's reads' args, once a source has cost to read: an org with none sends no warehouse query. */
export const readArgsOf = (
	props: CostProps,
	window: Readonly<{ startTime: string; endTime: string }> | null,
	sources: ReadonlyArray<CostSourceSummary> | null,
	generation = 0,
) => {
	if (window === null || sources === null || !hasSynced(sources)) return null
	const search = searchOf(props)
	const filters = requestFilters(search)
	const base: CostWindowArgs = {
		orgId: props.context.orgId,
		generation,
		startTime: window.startTime,
		endTime: window.endTime,
		...Option.match(Option.fromUndefinedOr(filters), {
			onNone: () => undefined,
			onSome: (filters) => ({ filters }),
		}),
		currency: search.currency,
	}
	const groupBy = groupByOf(search)
	return {
		totals: base,
		timeseries: { ...base, groupBy, limit: SERIES_LIMIT },
		// The order is the read's own: sorted by change, the top rows are the largest moves.
		breakdown: { ...base, groupBy, sortBy: sortOf(search), limit: BREAKDOWN_LIMIT },
		facets: {
			orgId: base.orgId,
			generation,
			startTime: base.startTime,
			endTime: base.endTime,
			filters: perDimension((dimension) => facetFilters(search, dimension)),
			currency: search.currency,
			limit: FACET_LIMIT,
		},
	}
}

const readsOf = (
	props: CostProps,
	model: CostModel,
	window: AsyncResult.AsyncResult<{
		readonly window: { readonly startTime: string; readonly endTime: string }
	}>,
	sources: SourcesResult,
) =>
	readArgsOf(
		props,
		AsyncResult.isSuccess(window) ? window.value.window : null,
		sourcesAnswer(sources),
		model.readGeneration,
	)

export const CostDef = Html.component({
	name: "CostPage",
	props: CostProps,
	model: CostModel,
	message: CostMessage,
	queries: {
		window: {
			query: ResolveCostWindow,
			args: ({ props, model }) => {
				const search = searchOf(props)
				return {
					startTime: search.startTime,
					endTime: search.endTime,
					preset: search.timePreset ?? DEFAULT_PRESET,
					timeZone: props.context.timeZone,
					refreshVersion: model.refreshVersion,
				}
			},
		},
		sources: {
			query: ListCostSources,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: (result) =>
				AsyncResult.isWaiting(result) || AsyncResult.isInitial(result)
					? undefined
					: CostMessage.SettledSources(),
		},
		totals: {
			query: GetCostTotals,
			args: ({ props, model, queries }) =>
				readsOf(props, model, queries.window, queries.sources)?.totals,
		},
		timeseries: {
			query: GetCostTimeseries,
			args: ({ props, model, queries }) =>
				readsOf(props, model, queries.window, queries.sources)?.timeseries,
		},
		breakdown: {
			query: GetCostBreakdown,
			args: ({ props, model, queries }) =>
				readsOf(props, model, queries.window, queries.sources)?.breakdown,
		},
		facets: {
			query: GetCostFacets,
			args: ({ props, model, queries }) =>
				readsOf(props, model, queries.window, queries.sources)?.facets,
		},
		links: { query: ListCostServiceLinks, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export type Queries = Parameters<Parameters<typeof CostDef.view>[0]>[0]["queries"]

/**
 * A read's answer on show: its own, also while it is read again, or the last one after a refresh of
 * it failed. The window's reads are keyed first (`CostPage`'s `currentRead`).
 */
export { valueOf }

/** A read's failure while it has no answer to show; null otherwise. */
export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	valueOf(result) !== null
		? null
		: AsyncResult.matchWithError(result, {
				onInitial: () => null,
				onError: (failure): LoadFailure | null => failure,
				onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
				onSuccess: () => null,
			})

/** The viewer's grants: all of them without a session; null until the session answers. */
export const grantsOf = (
	props: CostProps,
	grants: Queries["grants"],
): ReadonlyArray<Policy.Permission> | null =>
	!props.context.requiresSession ? Policy.allPermissions : valueOf(grants)

/** The saves need this permission: a viewer without it is offered no action that would be refused. */
export const canManageSources = (grants: ReadonlyArray<Policy.Permission> | null): boolean =>
	grants !== null && Policy.can(grants, "integrations:manage")

/** The viewer's grants are known and lack the permission: only then does the page say who has it. */
export const cannotManageSources = (grants: ReadonlyArray<Policy.Permission> | null): boolean =>
	grants !== null && !Policy.can(grants, "integrations:manage")

/** The org's cost sources once read, without those removed since; none before. */
export const sourcesOf = (model: Pick<CostModel, "removedIds">, sources: Queries["sources"]) =>
	Arr.filter(sourcesAnswer(sources) ?? [], (source) => !Arr.contains(model.removedIds, source.id))
