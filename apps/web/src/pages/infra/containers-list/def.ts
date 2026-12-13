// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The containers list's component definition: props, Model, messages and the reads. */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	ReadRememberedFilterSections,
} from "@maple/views/kit/filters/FilterSections"
import { Number as Num, Effect, Schema, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { InfraContainersSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	type InfraWindow,
	ListContainerFacets,
	ListInfraContainers,
	ReadContainersSummary,
	ResolveInfraWindow,
} from "../../../queries/infra"
import { FrameFields, reloadSpin, windowArgs } from "../kit/Frame"
import {
	ContainerScope,
	ContainerSortKey,
	Facet,
	FilterParam,
	filtersOf,
	PAGE_SIZE,
	pageIndexOf,
	sortOf,
} from "./derive"

export const DEFAULT_PRESET = "12h"

export const ContainersListProps = nativePageProps({ search: InfraContainersSearch })
export type ContainersListProps = typeof ContainersListProps.Type

export const ContainersListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	/** The URL's `q`, read on entry and on every change: a change starts the debounce. */
	ReadQuery: { q: Schema.String },
	ElapsedSearchDebounce: { query: Schema.String },
	ChangedScope: { scope: Schema.optional(ContainerScope) },
	ClickedSort: { key: ContainerSortKey },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedOnlyFacetOption: { facet: Facet, name: Schema.String },
	ClickedExcludeFacetOption: { facet: Facet, name: Schema.String },
	ClickedClearFilters: {},
	RemovedFilterChip: { param: FilterParam },
	ClickedPage: { direction: Schema.Literals([1, -1]) },
	ClickedRetryContainers: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedOpenInstall: {},
	ClosedInstall: {},
	ClosedRailSheet: {},
})
export type ContainersListMessage = typeof ContainersListMessage.Type

export const ContainersListModel = Schema.Struct({
	/** The name filter the server sees, 300 ms behind the search box. */
	debouncedQuery: Schema.String,
	/** The index snaps back to 0 whenever the reset key (filters, search, sort) changes. */
	page: Schema.Struct({ resetKey: Schema.String, index: Schema.Number }),
	filterSections: FilterSectionsModel,
	isInstallOpen: Schema.Boolean,
	...FrameFields,
})
export type ContainersListModel = typeof ContainersListModel.Type

/** The query lands after 300 ms of quiet. */
export const DebounceContainersSearch = Command.make(
	"infra-containers/DebounceSearch",
	{ args: { query: Schema.String } },
	({ query }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ContainersListMessage.ElapsedSearchDebounce({ query })),
)

export const CompleteContainersReloadSpin = reloadSpin("infra-containers/CompleteReloadSpin", (version) =>
	ContainersListMessage.CompletedReloadSpin({ version }),
)

export const ReadContainersFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ContainersListMessage.ReadRememberedSections({ remembered })),
	)

/** The resolved window's bounds, or none while it resolves. */
const windowFields = <E>(window: AsyncResult.AsyncResult<InfraWindow, E>) =>
	AsyncResult.isSuccess(window) ? window.value.window : undefined

export const ContainersListDef = Html.component({
	name: "ContainersListPage",
	props: ContainersListProps,
	model: ContainersListModel,
	message: ContainersListMessage,
	queries: {
		window: {
			query: ResolveInfraWindow,
			args: ({ props, model }) =>
				windowArgs(props.search, DEFAULT_PRESET, props.context.timeZone, model.refreshVersion),
		},
		containers: {
			query: ListInfraContainers,
			args: ({ props, model, queries }) => {
				const window = windowFields(queries.window)
				if (window === undefined) return undefined
				const query = Str.trim(model.debouncedQuery)
				return {
					orgId: props.context.orgId,
					...window,
					...filtersOf(props.search),
					search: query === "" ? undefined : query,
					scope: props.search.scope,
					...sortOf(props.search),
					limit: PAGE_SIZE,
					offset: Num.multiply(
						pageIndexOf(model.page, props.search, model.debouncedQuery),
						PAGE_SIZE,
					),
				}
			},
		},
		summary: {
			query: ReadContainersSummary,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
						hostNames: props.search.hostNames,
						environments: props.search.environments,
					})),
				)
			},
		},
		facets: {
			query: ListContainerFacets,
			args: ({ props, queries }) => {
				const window = windowFields(queries.window)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window), (window) => ({
						orgId: props.context.orgId,
						...window,
					})),
				)
			},
		},
	},
})

export type H = Html.H<ContainersListMessage>
