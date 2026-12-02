// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local sessions list's Model, messages and reads (`LocalSessionsPage.ts` draws it): browser
 * sessions in the window, filtered by service, browser, device, errors and URL search, 50 a page.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Duration, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { HttpClient } from "effect/http"
import { withParams } from "../../../page/contract"
import { fetchSessionFacets, fetchSessionPage, filtersOf, nextCursor } from "../../../page/sessions/fetch"
import { SessionFacets, SessionRow } from "../../../page/sessions/model"
import { queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow } from "../../data/window"

export { SessionFacets, SessionRow }

export const FacetParam = Schema.Literals(["service", "browser", "device"])
export type FacetParam = typeof FacetParam.Type

export const LocalSessionsModel = Schema.Struct({
	/** What is typed; `searchSent` is the hash's `q` it was typed over, so a new `q` replaces it. */
	searchText: Schema.String,
	searchSent: Schema.String,
	searchVersion: Schema.Number,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalSessionsModel = typeof LocalSessionsModel.Type

export const LocalSessionsMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ChangedSearch: { text: Schema.String },
	ClickedClearSearch: {},
	ElapsedSearchDebounce: { version: Schema.Number },
	ToggledErrorsOnly: {},
	ToggledFacetOption: { param: FacetParam, name: Schema.String },
	ClickedClearFilters: {},
	ClickedClearAllFilters: {},
	ClickedLoadMore: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The list settled empty: the root reads (or reuses) the signal's presence. */
	SettledEmpty: {},
})
export type LocalSessionsMessage = typeof LocalSessionsMessage.Type

/** Every sessions read; Refresh invalidates it. */
export const SessionsTag = Query.Tag("local-sessions")

const RequestArgs = {
	service: Schema.NullOr(Schema.String),
	browser: Schema.NullOr(Schema.String),
	device: Schema.NullOr(Schema.String),
	errorsOnly: Schema.Boolean,
	search: Schema.NullOr(Schema.String),
	startTime: Schema.String,
	endTime: Schema.String,
	apiBase: Schema.String,
}
type RequestArgs = Schema.Struct.Type<typeof RequestArgs>

const filtersFrom = (args: RequestArgs) => ({
	service: args.service ?? undefined,
	browser: args.browser ?? undefined,
	device: args.device ?? undefined,
	errorsOnly: args.errorsOnly,
	search: args.search ?? undefined,
})

const SessionsCursor = Schema.Struct({ startTime: Schema.DateTimeUtc, sessionId: Schema.String })

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [SessionsTag] } as const

/** The list, newest first, a page at a time after the last loaded page's cursor. */
export class ListLocalSessions extends Query.InfiniteService<ListLocalSessions>()("local/ListSessions", {
	args: RequestArgs,
	page: Schema.Array(SessionRow),
	items: (page: ReadonlyArray<SessionRow>) => page,
	key: (row) => row.sessionId,
	cursor: SessionsCursor,
	next: (lastPage) => Option.fromUndefinedOr(nextCursor(lastPage)),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: RequestArgs, cursor: Option.Option<typeof SessionsCursor.Type>) =>
				fetchSessionPage(
					filtersFrom(args),
					{ startTime: args.startTime, endTime: args.endTime },
					Option.getOrUndefined(cursor),
					args.apiBase,
				).pipe(Effect.provideService(HttpClient.HttpClient, http)),
		),
	)
}

export class ReadLocalSessionFacets extends Query.Service<ReadLocalSessionFacets>()(
	"local/ReadSessionFacets",
	{
		args: RequestArgs,
		success: SessionFacets,
		...common,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: RequestArgs) =>
				fetchSessionFacets(
					filtersFrom(args),
					{ startTime: args.startTime, endTime: args.endTime },
					args.apiBase,
				).pipe(Effect.provideService(HttpClient.HttpClient, http)),
		),
	)
}

/** Refetches every sessions read in place. */
export class RefreshSessions extends Command.Service<RefreshSessions>()("local/RefreshSessions", {
	invalidates: () => [SessionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteSessionsReloadSpin = Command.make(
	"local/CompleteSessionsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalSessionsMessage.CompletedReloadSpin({ version })),
)

/** The 300 ms pause before a typed search commits. */
export const WaitSessionsSearch = Command.make(
	"local/WaitSessionsSearch",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), LocalSessionsMessage.ElapsedSearchDebounce({ version })),
)

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

/** The hash's `q`. */
export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

type Window = AsyncResult.AsyncResult<{
	readonly window: { readonly startTime: string; readonly endTime: string }
}>

/** What the list and facets read: the hash's filters in the window; nothing until the window is read. */
export const requestArgsOf = (props: NativePageProps, window: Window): RequestArgs | undefined => {
	if (!AsyncResult.isSuccess(window)) return undefined
	const filters = filtersOf(searchParamsOf(props))
	return {
		service: filters.service ?? null,
		browser: filters.browser ?? null,
		device: filters.device ?? null,
		errorsOnly: filters.errorsOnly,
		search: filters.search ?? null,
		...window.value.window,
		apiBase: props.context.env.apiBase,
	}
}

export const LocalSessionsDef = Html.component({
	name: "LocalSessionsPage",
	props: NativePageProps,
	model: LocalSessionsModel,
	message: LocalSessionsMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		list: {
			query: ListLocalSessions,
			args: ({ props, queries }) => requestArgsOf(props, queries.window),
			onChange: (result) =>
				AsyncResult.isSuccess(result) && result.value.items.length === 0
					? LocalSessionsMessage.SettledEmpty()
					: undefined,
		},
		facets: {
			query: ReadLocalSessionFacets,
			args: ({ props, queries }) => requestArgsOf(props, queries.window),
		},
	},
})

/** The same page with `updates` in the hash. */
export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localSessionsDataLayers = [
	ResolveLocalWindow.layer,
	ListLocalSessions.layer,
	ReadLocalSessionFacets.layer,
	RefreshSessions.layer,
] as const
