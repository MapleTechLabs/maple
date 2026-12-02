// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cost page's component: props, Model, reads, and what is derived from them. */
import { Html } from "@effect/ui/html"
import { CostSourceSummary } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { CostSourceId } from "@maple/primitives"
import * as Chart from "@maple/views/charts/chart"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../../shell"
import { CostSearch } from "../../../../route/search"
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
import type { PresetValue } from "../../../../page/kit/time-controls"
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

// `/cost`: what the org's cloud and AI accounts billed each day, by provider and service, next to its
// telemetry. Every member reads it; `integrations:manage` adds and removes sources and service
// links, `slos:manage` sets budgets.

export const CostProps = nativePageProps({ search: CostSearch })
export type CostProps = typeof CostProps.Type

export const COST_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [{ label: "Cloud cost", isPageHeading: true }]

export const DEFAULT_PRESET: PresetValue = "30d"

/** The keys that get their own series in the chart; the rest fold into "Other". */
export const SERIES_LIMIT = 8
const BREAKDOWN_LIMIT = 100
/** The values each rail section can offer, by cost. */
const FACET_LIMIT = 100

export const THEME_TOKENS = BAR_CHART_TOKENS

/** The add-source dialog's step: the providers, a credential's form, a connection's step, the request. */
export const AddStep = Schema.Union([Schema.Literals(["pick", "request"]), PickedStep])
export type AddStep = typeof AddStep.Type

export const CostModel = Schema.Struct({
	filterSections: FilterSectionsModel,
	chart: Chart.Model,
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
	linkOpen: Schema.Boolean,
	linkTarget: Schema.NullOr(LinkTarget),
	linkOpening: Schema.Number,
	/** A write in flight (a save in the dialog, a removal) or its sources being read again. */
	sourceWrite: Schema.Literals(["Idle", "Saving", "Removing"]),
})
export type CostModel = typeof CostModel.Type

export const ENTRY_MODEL = (filterSections: CostModel["filterSections"]): CostModel => ({
	filterSections,
	chart: Chart.init(),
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
	AsyncResult.isSuccess(sources) ? sources.value.sources : null

/** The window's reads' args, once a source has cost to read: an org with none sends no warehouse query. */
const windowArgsOf = (
	props: CostProps,
	window: AsyncResult.AsyncResult<{
		readonly window: { readonly startTime: string; readonly endTime: string }
	}>,
	sources: SourcesResult,
): CostWindowArgs | undefined => {
	const answered = sourcesAnswer(sources)
	if (!AsyncResult.isSuccess(window) || answered === null || !hasSynced(answered)) return undefined
	const filters = requestFilters(searchOf(props))
	return {
		orgId: props.context.orgId,
		startTime: window.value.window.startTime,
		endTime: window.value.window.endTime,
		...(filters === undefined ? undefined : { filters }),
	}
}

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
		sources: { query: ListCostSources, args: ({ props }) => ({ orgId: props.context.orgId }) },
		totals: {
			query: GetCostTotals,
			args: ({ props, queries }) => windowArgsOf(props, queries.window, queries.sources),
		},
		timeseries: {
			query: GetCostTimeseries,
			args: ({ props, queries }) => {
				const window = windowArgsOf(props, queries.window, queries.sources)
				return window === undefined
					? undefined
					: { ...window, groupBy: groupByOf(searchOf(props)), limit: SERIES_LIMIT }
			},
		},
		breakdown: {
			query: GetCostBreakdown,
			args: ({ props, queries }) => {
				const window = windowArgsOf(props, queries.window, queries.sources)
				const search = searchOf(props)
				// The order is the read's own: sorted by change, the top rows are the largest moves.
				return window === undefined
					? undefined
					: {
							...window,
							groupBy: groupByOf(search),
							sortBy: sortOf(search),
							limit: BREAKDOWN_LIMIT,
						}
			},
		},
		facets: {
			query: GetCostFacets,
			args: ({ props, queries }) => {
				const window = windowArgsOf(props, queries.window, queries.sources)
				const search = searchOf(props)
				return window === undefined
					? undefined
					: {
							orgId: window.orgId,
							startTime: window.startTime,
							endTime: window.endTime,
							filters: perDimension((dimension) => facetFilters(search, dimension)),
							limit: FACET_LIMIT,
						}
			},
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

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** A read's failure while it has no answer to show; null otherwise. */
export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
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
