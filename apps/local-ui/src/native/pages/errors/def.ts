// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local errors page's Model, messages and reads (`LocalErrorsPage.ts` draws it): error types
 * grouped by fingerprint in the window, filtered by service, environment and root spans.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Duration, Effect, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { withParams } from "../../../page/contract"
import { queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import {
	ErrorsFacets,
	ErrorsSummary,
	errorsFiltersOf,
	ErrorTrace,
	ErrorTypeRow,
	fetchErrorsByType,
	fetchErrorsFacets,
	fetchErrorsSummary,
	fetchErrorTraces,
} from "./fetch"

export { ErrorsFacets, ErrorsSummary, ErrorTrace, ErrorTypeRow }

export const FacetParam = Schema.Literals(["service", "env"])
export type FacetParam = typeof FacetParam.Type

export const LocalErrorsModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	sections: FilterSectionsModel,
	isFilterDrawerOpen: Schema.Boolean,
})
export type LocalErrorsModel = typeof LocalErrorsModel.Type

export const LocalErrorsMessage = UiSchema.TaggedEnum({
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ToggledRootOnly: {},
	ToggledFacetOption: { param: FacetParam, name: Schema.String },
	ClickedClearFilters: {},
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClickedOpenFilters: {},
	ClosedFilters: {},
	/** The list settled empty: the root reads (or reuses) the traces presence. */
	SettledEmpty: {},
})
export type LocalErrorsMessage = typeof LocalErrorsMessage.Type

/** Every errors read; Refresh invalidates it. */
export const ErrorsTag = Query.Tag("local-errors")

export const ErrorsArgs = {
	service: Schema.NullOr(Schema.String),
	env: Schema.NullOr(Schema.String),
	rootOnly: Schema.Boolean,
	startTime: Schema.String,
	endTime: Schema.String,
	apiBase: Schema.String,
}
export type ErrorsArgs = Schema.Struct.Type<typeof ErrorsArgs>

const filtersFrom = (args: ErrorsArgs) => ({
	service: args.service ?? undefined,
	env: args.env ?? undefined,
	rootOnly: args.rootOnly,
})
const boundsFrom = (args: ErrorsArgs) => ({ startTime: args.startTime, endTime: args.endTime })

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [ErrorsTag] } as const

const withHttp =
	<A extends ErrorsArgs, B, E>(run: (args: A) => Effect.Effect<B, E, HttpClient.HttpClient>) =>
	(http: HttpClient.HttpClient) =>
	(args: A) =>
		Effect.provideService(run(args), HttpClient.HttpClient, http)

export class ReadErrorsSummary extends Query.Service<ReadErrorsSummary>()("local/ReadErrorsSummary", {
	args: ErrorsArgs,
	success: Schema.NullOr(ErrorsSummary),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			withHttp((args: ErrorsArgs) =>
				fetchErrorsSummary(filtersFrom(args), boundsFrom(args), args.apiBase),
			),
		),
	)
}

export class ReadErrorsByType extends Query.Service<ReadErrorsByType>()("local/ReadErrorsByType", {
	args: ErrorsArgs,
	success: Schema.Array(ErrorTypeRow),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			withHttp((args: ErrorsArgs) =>
				fetchErrorsByType(filtersFrom(args), boundsFrom(args), args.apiBase),
			),
		),
	)
}

export class ReadErrorsFacets extends Query.Service<ReadErrorsFacets>()("local/ReadErrorsFacets", {
	args: ErrorsArgs,
	success: ErrorsFacets,
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			withHttp((args: ErrorsArgs) =>
				fetchErrorsFacets(filtersFrom(args), boundsFrom(args), args.apiBase),
			),
		),
	)
}

export const ErrorTracesArgs = { fingerprintHash: Schema.String, ...ErrorsArgs }
type ErrorTracesArgs = Schema.Struct.Type<typeof ErrorTracesArgs>

/** The most recently errored traces of one fingerprint, read while its card is open. */
export class ReadErrorTraces extends Query.Service<ReadErrorTraces>()("local/ReadErrorTraces", {
	args: ErrorTracesArgs,
	success: Schema.Array(ErrorTrace),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			withHttp((args: ErrorTracesArgs) =>
				fetchErrorTraces(args.fingerprintHash, filtersFrom(args), boundsFrom(args), args.apiBase),
			),
		),
	)
}

export class RefreshErrors extends Command.Service<RefreshErrors>()("local/RefreshErrors", {
	invalidates: () => [ErrorsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteErrorsReloadSpin = Command.make(
	"local/CompleteErrorsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalErrorsMessage.CompletedReloadSpin({ version })),
)

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

type Window = AsyncResult.AsyncResult<{
	readonly window: { readonly startTime: string; readonly endTime: string }
}>

/** What every errors read takes: the hash's filters in the window; nothing until the window is read. */
export const errorsArgsOf = (props: NativePageProps, window: Window): ErrorsArgs | undefined => {
	if (!AsyncResult.isSuccess(window)) return undefined
	const filters = errorsFiltersOf(searchParamsOf(props))
	return {
		service: filters.service ?? null,
		env: filters.env ?? null,
		rootOnly: filters.rootOnly,
		...window.value.window,
		apiBase: props.context.env.apiBase,
	}
}

export const LocalErrorsDef = Html.component({
	name: "LocalErrorsPage",
	props: NativePageProps,
	model: LocalErrorsModel,
	message: LocalErrorsMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		summary: {
			query: ReadErrorsSummary,
			args: ({ props, queries }) => errorsArgsOf(props, queries.window),
		},
		byType: {
			query: ReadErrorsByType,
			args: ({ props, queries }) => errorsArgsOf(props, queries.window),
			onChange: (result) =>
				AsyncResult.isSuccess(result) && result.value.length === 0
					? LocalErrorsMessage.SettledEmpty()
					: undefined,
		},
		facets: {
			query: ReadErrorsFacets,
			args: ({ props, queries }) => errorsArgsOf(props, queries.window),
		},
	},
})

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localErrorsDataLayers = [
	ResolveLocalWindow.layer,
	ReadErrorsSummary.layer,
	ReadErrorsByType.layer,
	ReadErrorsFacets.layer,
	ReadErrorTraces.layer,
	RefreshErrors.layer,
] as const
