// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local services page's Model, messages and reads (`LocalServicesPage.ts` draws it): the
 * service catalog in the window, filtered by environment and namespace (in SQL) and name (here).
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import type { FilterOption } from "@maple/views/ui/filters/filter-section.helpers"
import { Array as Arr, Duration, Effect, Option, Schema, String as Str } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { withParams } from "../../../page/contract"
import { queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import { Catalog, fetchCatalog, type ServiceCatalogEntry } from "./fetch"

export const FacetParam = Schema.Literals(["env", "ns"])
export type FacetParam = typeof FacetParam.Type

export const LocalServicesModel = Schema.Struct({
	searchText: Schema.String,
	searchSent: Schema.String,
	searchVersion: Schema.Number,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalServicesModel = typeof LocalServicesModel.Type

export const LocalServicesMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ChangedSearch: { text: Schema.String },
	ClickedClearSearch: {},
	ElapsedSearchDebounce: { version: Schema.Number },
	ToggledFacetOption: { param: FacetParam, name: Schema.String },
	ClickedClearFacets: {},
	ClickedClearFilters: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The list settled empty: the root reads (or reuses) the traces presence. */
	SettledEmpty: {},
})
export type LocalServicesMessage = typeof LocalServicesMessage.Type

/** Every services read; Refresh invalidates it. */
export const ServicesTag = Query.Tag("local-services")

export const CatalogArgs = {
	env: Schema.NullOr(Schema.String),
	ns: Schema.NullOr(Schema.String),
	startTime: Schema.String,
	endTime: Schema.String,
	apiBase: Schema.String,
}
type CatalogArgs = Schema.Struct.Type<typeof CatalogArgs>

/** One env/ns slice of the catalog (null = unfiltered); the rows and the facets share a key unfiltered. */
export class ReadServiceCatalog extends Query.Service<ReadServiceCatalog>()("local/ReadServiceCatalog", {
	args: CatalogArgs,
	success: Catalog,
	error: LoadFailure,
	staleTime: Duration.infinity,
	tags: [ServicesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: CatalogArgs) =>
				Effect.provideService(
					fetchCatalog(
						args.env ?? undefined,
						args.ns ?? undefined,
						{ startTime: args.startTime, endTime: args.endTime },
						args.apiBase,
					),
					HttpClient.HttpClient,
					http,
				),
		),
	)
}

export class RefreshServices extends Command.Service<RefreshServices>()("local/RefreshServices", {
	invalidates: () => [ServicesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteServicesReloadSpin = Command.make(
	"local/CompleteServicesReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalServicesMessage.CompletedReloadSpin({ version })),
)

export const WaitServicesSearch = Command.make(
	"local/WaitServicesSearch",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), LocalServicesMessage.ElapsedSearchDebounce({ version })),
)

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

export type ServicesFilters = Readonly<{
	env: string | undefined
	ns: string | undefined
	search: string | undefined
}>

export const filtersOf = (props: NativePageProps): ServicesFilters => {
	const query = searchParamsOf(props)
	return {
		env: query.get("env") || undefined,
		ns: query.get("ns") || undefined,
		search: query.get("q") || undefined,
	}
}

export const activeFilterCount = (filters: ServicesFilters): number =>
	Arr.filter([filters.env, filters.ns], Boolean).length

type WindowResult = AsyncResult.AsyncResult<ResolvedWindow>
type CatalogResult = AsyncResult.AsyncResult<Catalog, LoadFailure>

const catalogArgs = (
	props: NativePageProps,
	window: WindowResult,
	slice: Readonly<{ env: string | undefined; ns: string | undefined }>,
): CatalogArgs | undefined =>
	AsyncResult.isSuccess(window)
		? {
				env: slice.env ?? null,
				ns: slice.ns ?? null,
				...window.value.window,
				apiBase: props.context.env.apiBase,
			}
		: undefined

/** The rows: the filtered catalog, narrowed here by the name search. */
export const visibleEntries = (
	catalog: CatalogResult,
	filters: ServicesFilters,
): ReadonlyArray<ServiceCatalogEntry> => {
	const all = Option.getOrElse(AsyncResult.value(catalog), () => [])
	const needle = filters.search === undefined ? undefined : Str.toLowerCase(filters.search)
	return needle ? Arr.filter(all, (entry) => Str.includes(needle)(Str.toLowerCase(entry.serviceName))) : all
}

const countBy = (
	entries: ReadonlyArray<ServiceCatalogEntry>,
	pick: (entry: ServiceCatalogEntry) => ReadonlyArray<string>,
): ReadonlyArray<FilterOption> => {
	const counts = new Map<string, number>()
	Arr.forEach(entries, (entry) =>
		Arr.forEach(pick(entry), (name) => counts.set(name, (counts.get(name) ?? 0) + 1)),
	)
	return Arr.map([...counts.entries()], ([name, count]) => ({ name, count })).sort((a, b) =>
		b.count !== a.count ? b.count - a.count : Str.localeCompare(b.name)(a.name),
	)
}

/** Facets from the unfiltered catalog, each counted under the other facet only. */
export const facetsOf = (unfiltered: CatalogResult, filters: ServicesFilters) => {
	const all = Option.getOrElse(AsyncResult.value(unfiltered), () => [])
	const { env, ns } = filters
	return {
		envFacets: countBy(
			ns ? Arr.filter(all, (e) => e.serviceNamespaces.includes(ns)) : all,
			(e) => e.deploymentEnvironments,
		),
		nsFacets: countBy(
			env ? Arr.filter(all, (e) => e.deploymentEnvironments.includes(env)) : all,
			(e) => e.serviceNamespaces,
		),
	}
}

export const LocalServicesDef = Html.component({
	name: "LocalServicesPage",
	props: NativePageProps,
	model: LocalServicesModel,
	message: LocalServicesMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		catalog: {
			query: ReadServiceCatalog,
			args: ({ props, queries }) => catalogArgs(props, queries.window, filtersOf(props)),
		},
		unfiltered: {
			query: ReadServiceCatalog,
			args: ({ props, queries }) =>
				catalogArgs(props, queries.window, { env: undefined, ns: undefined }),
		},
	},
})

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localServicesDataLayers = [
	ResolveLocalWindow.layer,
	ReadServiceCatalog.layer,
	RefreshServices.layer,
] as const
