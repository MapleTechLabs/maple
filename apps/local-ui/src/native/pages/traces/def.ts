// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local traces list's Model, messages and reads (`LocalTracesPage.ts` draws it): traces in
 * the window a page at a time, root or span scoped, with facets counted under the other filters.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { formatCompact } from "@maple/views/ui/filters/range-format"
import { Array as Arr, Duration, Effect, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { withParams } from "../../../page/contract"
import { queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import { fetchTraceFacets } from "./fetch-facets"
import { fetchTracePage, nextCursor } from "./fetch-traces"
import { FILTER_KEYS, filtersOf, type TraceFilters } from "./filters"
import { TraceFacets, TraceRow } from "./rows"

/** A sidebar facet the list takes one value of: its URL param. */
export const FacetParam = Schema.Literals(["env", "ns", "service", "span", "method", "status"])
export type FacetParam = typeof FacetParam.Type

const DurationDraft = Schema.Struct({ min: Schema.String, max: Schema.String })

export const LocalTracesModel = Schema.Struct({
	searchText: Schema.String,
	searchSent: Schema.String,
	searchVersion: Schema.Number,
	/** The range filter's draft, and the committed range (`durationKey`) it was typed against. */
	durationDraft: DurationDraft,
	durationFor: Schema.String,
	durationVersion: Schema.Number,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalTracesModel = typeof LocalTracesModel.Type

export const LocalTracesMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ClickedLoadMore: {},
	ChangedSearch: { text: Schema.String },
	ClickedClearSearch: {},
	ElapsedSearchDebounce: { version: Schema.Number },
	ToggledErrorsOnly: {},
	ToggledFacetOption: { param: FacetParam, name: Schema.String },
	ChangedDurationDraft: { min: Schema.String, max: Schema.String },
	CommittedDurationDraft: {},
	ElapsedDurationDebounce: { version: Schema.Number },
	AppliedDuration: { min: Schema.NullOr(Schema.Number), max: Schema.NullOr(Schema.Number) },
	ClickedClearFilters: {},
	ClickedExitSpanScope: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The list settled empty: the root reads (or reuses) the traces presence. */
	SettledEmpty: {},
})
export type LocalTracesMessage = typeof LocalTracesMessage.Type

/** Every traces read; Refresh invalidates it. */
export const TracesTag = Query.Tag("local-traces")

/** The list's filters as the reads take them: the hash's query, which `filtersOf` reads. */
export const TracesArgs = {
	search: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	apiBase: Schema.String,
}
export type TracesArgs = Schema.Struct.Type<typeof TracesArgs>

const filtersFrom = (args: TracesArgs): TraceFilters => filtersOf(new URLSearchParams(args.search))
const boundsFrom = (args: TracesArgs) => ({ startTime: args.startTime, endTime: args.endTime })

const TraceCursor = Schema.Struct({ timestamp: Schema.DateTimeUtc, traceId: Schema.String })

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [TracesTag] } as const

/** The list, newest first, a page at a time after the last loaded page's cursor. */
export class ListLocalTraces extends Query.InfiniteService<ListLocalTraces>()("local/ListTraces", {
	args: TracesArgs,
	page: Schema.Array(TraceRow),
	items: (page: ReadonlyArray<TraceRow>) => page,
	key: (row) => row.traceId,
	cursor: TraceCursor,
	next: (lastPage) => Option.fromUndefinedOr(nextCursor(lastPage)),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: TracesArgs, cursor: Option.Option<typeof TraceCursor.Type>) =>
				fetchTracePage(
					filtersFrom(args),
					boundsFrom(args),
					Option.getOrUndefined(cursor),
					args.apiBase,
				).pipe(Effect.provideService(HttpClient.HttpClient, http)),
		),
	)
}

export class ReadLocalTraceFacets extends Query.Service<ReadLocalTraceFacets>()("local/ReadTraceFacets", {
	args: TracesArgs,
	success: TraceFacets,
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: TracesArgs) =>
				fetchTraceFacets(filtersFrom(args), boundsFrom(args), args.apiBase).pipe(
					Effect.provideService(HttpClient.HttpClient, http),
				),
		),
	)
}

export class RefreshTraces extends Command.Service<RefreshTraces>()("local/RefreshTraces", {
	invalidates: () => [TracesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteTracesReloadSpin = Command.make(
	"local/CompleteTracesReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalTracesMessage.CompletedReloadSpin({ version })),
)

export const WaitTracesSearch = Command.make(
	"local/WaitTracesSearch",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), LocalTracesMessage.ElapsedSearchDebounce({ version })),
)

export const WaitTracesDuration = Command.make(
	"local/WaitTracesDuration",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(
			Effect.sleep(Duration.millis(300)),
			LocalTracesMessage.ElapsedDurationDebounce({ version }),
		),
)

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

export const traceFiltersOf = (props: NativePageProps): TraceFilters => filtersOf(searchParamsOf(props))

/** The params the reads depend on, in one order: another param (the range, a selection) keeps the key. */
const READ_KEYS = [...FILTER_KEYS, "q", "scope"]

const readSearchOf = (props: NativePageProps): string => {
	const query = searchParamsOf(props)
	return new URLSearchParams(
		Arr.flatMap(READ_KEYS, (key) => {
			const value = query.get(key)
			return value ? [[key, value] as const] : []
		}),
	).toString()
}

export const tracesArgsOf = (
	props: NativePageProps,
	window: AsyncResult.AsyncResult<ResolvedWindow>,
): TracesArgs | undefined =>
	AsyncResult.isSuccess(window)
		? { search: readSearchOf(props), ...window.value.window, apiBase: props.context.env.apiBase }
		: undefined

/** The committed duration range as the draft is keyed: a change from outside resets the draft. */
export const durationKey = (filters: TraceFilters): string =>
	`${filters.minDurationMs ?? ""}-${filters.maxDurationMs ?? ""}`

/** The committed range formatted for the inputs. */
export const durationDraftOf = (filters: TraceFilters) => ({
	min: formatCompact(filters.minDurationMs, "ms"),
	max: formatCompact(filters.maxDurationMs, "ms"),
})

/** The draft while it was typed against the committed range, else the committed range. */
export const durationDraftShown = (model: LocalTracesModel, props: NativePageProps) => {
	const filters = traceFiltersOf(props)
	return model.durationFor === durationKey(filters) ? model.durationDraft : durationDraftOf(filters)
}

export const LocalTracesDef = Html.component({
	name: "LocalTracesPage",
	props: NativePageProps,
	model: LocalTracesModel,
	message: LocalTracesMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		list: { query: ListLocalTraces, args: ({ props, queries }) => tracesArgsOf(props, queries.window) },
		facets: {
			query: ReadLocalTraceFacets,
			args: ({ props, queries }) => tracesArgsOf(props, queries.window),
		},
	},
})

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localTracesDataLayers = [
	ResolveLocalWindow.layer,
	ListLocalTraces.layer,
	ReadLocalTraceFacets.layer,
	RefreshTraces.layer,
] as const
