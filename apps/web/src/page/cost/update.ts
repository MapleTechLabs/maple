import {
	type CostSourceSummary,
	CostSourcesResponse,
	PLANETSCALE_COST_RECONNECT_CODE,
	type VercelCostTeam,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { VcsInstallationId } from "@maple/domain/vcs"
import type { CostSourceId } from "@maple/primitives"
import { Array as Arr, Option, Result, Schema, String as Str } from "effect"
import { AsyncData, Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Keyed from "@maple/views/data/keyed"
import { failureMessage, type LoadFailure } from "@maple/views/data/load-failure"
import { requestKey } from "@maple/views/data/request-key"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import type { Resources } from "../../platform/resources"
import { AppRoute, hrefOf } from "../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../contract"
import { applySteps, chain, keyed } from "../kit/keyed-step"
import { pickerStep } from "../kit/page-time"
import { routeWindowStep, snapModeOf } from "../kit/route-window"
import type { PresetValue } from "../kit/time-controls"
import * as FeatureRequest from "../kit/feature-request"
import * as TimeRangePicker from "../kit/time-range-picker"
import {
	AddGcpCostSource,
	AddGithubCostSource,
	AddPlanetScaleCostSource,
	AddVercelCostSource,
	type BreakdownInput,
	CompleteReloadSpin,
	FetchCostBreakdown,
	FetchCostFacets,
	type FacetsInput,
	FetchCostServiceLinks,
	FetchCostSources,
	FetchCostTimeseries,
	FetchCostTotals,
	FetchGcpCostStatus,
	FetchGithubCostInstallations,
	FetchPlanetScaleCostStatus,
	FetchVercelCostStatus,
	ReadCostGrants,
	RemoveGcpCostSource,
	RemoveGithubCostSource,
	RemovePlanetScaleCostSource,
	RemoveVercelCostSource,
	ResolveWindow,
	type TimeseriesInput,
	type WindowInput,
} from "./command"
import {
	DEFAULT_GROUP_BY,
	facetFilters,
	perDimension,
	groupByOf,
	onlyFilter,
	toggledFilter,
	hasSynced,
	isUnderADay,
	requestFilters,
	wholeDaySearch,
	sortOf,
	withoutFilter,
	withoutFilters,
} from "../../native/pages/cost/shared/derive"
import { CREDENTIAL_SOURCES } from "./credential-sources"
import { gcpConnectorOf } from "../../native/pages/cost/shared/gcp-export"
import * as LinkDialog from "./link-dialog"
import { Message } from "./message"
import { type AddStep, type Model, planetScaleStepOf, type Search, vercelStepOf } from "./model"
import {
	COST_PROVIDERS,
	type CredentialProvider,
	isCredentialProvider,
} from "../../native/pages/cost/shared/providers"

type Return = PageReturn<Model, Message>
type Cmd = Command.Command<Message, never, Resources>

export const DEFAULT_PRESET: PresetValue = "30d"

/** The API's code for a write refused because the org's connection changed under it. */
const CONNECTION_CHANGED_CODE = "integration_connection_changed"

/** The keys that get their own series in the chart; the rest fold into "Other". */
export const SERIES_LIMIT = 8
const BREAKDOWN_LIMIT = 100
/** The values each rail section can offer, by cost. */
const FACET_LIMIT = 100

const resolveCommand = (model: Model, context: PageContext, mode: Keyed.RequestMode): Cmd =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

const navigate = (model: Model, search: Search): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: hrefOf(AppRoute.Cost({ search })),
		isReplace: false,
	}),
})

const requestSources = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return =>
	applySteps<Model, Message>(model, [
		keyed(
			model.sources,
			requestKey(context.orgId, "costSources", {}),
			mode,
			(sources) => ({ sources }),
			(key) => FetchCostSources({ key }),
		),
	])

/** The window's reads, once a source has cost to read: an org with none sends no warehouse query. */
const requestData = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return => {
	const sources = Option.getOrUndefined(AsyncData.getData(model.sources.data))
	if (model.window === null || sources === undefined) return { model }
	// No source has cost: what was read for the sources there were is dropped. The reads are
	// keyed by the window, not by the sources, so it would stand in for the next source's cost.
	if (!hasSynced(sources.sources)) {
		return {
			model: {
				...model,
				totals: Keyed.idle(),
				timeseries: Keyed.idle(),
				breakdown: Keyed.idle(),
				facets: Keyed.idle(),
			},
		}
	}
	const filters = requestFilters(model.search)
	const window: WindowInput = {
		startTime: model.window.startTime,
		endTime: model.window.endTime,
		...(filters === undefined ? undefined : { filters }),
	}
	const groupBy = groupByOf(model.search)
	const timeseries: TimeseriesInput = { ...window, groupBy, limit: SERIES_LIMIT }
	// The order is the read's own: sorted by change, the top rows are the largest moves.
	const breakdown: BreakdownInput = {
		...window,
		groupBy,
		sortBy: sortOf(model.search),
		limit: BREAKDOWN_LIMIT,
	}
	const facets: FacetsInput = {
		startTime: model.window.startTime,
		endTime: model.window.endTime,
		filters: perDimension((dimension) => facetFilters(model.search, dimension)),
		limit: FACET_LIMIT,
	}
	return applySteps<Model, Message>(model, [
		keyed(
			model.facets,
			requestKey(context.orgId, "costFacets", { data: facets }),
			mode,
			(next) => ({ facets: next }),
			(key) => FetchCostFacets({ key, input: facets }),
		),
		keyed(
			model.totals,
			requestKey(context.orgId, "costTotals", { data: window }),
			mode,
			(totals) => ({ totals }),
			(key) => FetchCostTotals({ key, input: window }),
		),
		keyed(
			model.timeseries,
			requestKey(context.orgId, "costTimeseries", { data: timeseries }),
			mode,
			(next) => ({ timeseries: next }),
			(key) => FetchCostTimeseries({ key, input: timeseries }),
		),
		keyed(
			model.breakdown,
			requestKey(context.orgId, "costBreakdown", { data: breakdown }),
			mode,
			(next) => ({ breakdown: next }),
			(key) => FetchCostBreakdown({ key, input: breakdown }),
		),
	])
}

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const model: Model = {
		search: wholeDaySearch(route.search),
		window: null,
		nowMs: 0,
		sources: Keyed.idle(),
		totals: Keyed.idle(),
		timeseries: Keyed.idle(),
		breakdown: Keyed.idle(),
		facets: Keyed.idle(),
		filterSections: FilterSections.init(),
		timePicker: TimeRangePicker.init("cost-time-range"),
		chart: Chart.init(),
		themeColors: null,
		chartRuntime: { _tag: "Loading" },
		refreshVersion: 0,
		isReloading: false,
		// Without Clerk there are no roles: everyone may do everything.
		grants: isClerkAuthEnabled ? null : Policy.allPermissions,
		addDialog: Dialog.init("cost-add-source", "dialog"),
		addStep: "pick",
		providerSearch: "",
		credentialDraft: Field.init(),
		credentialError: null,
		vercel: Keyed.idle(),
		vercelError: null,
		planetscale: Keyed.idle(),
		planetscaleError: null,
		gcp: Keyed.idle(),
		gcpConnectorId: null,
		gcpTableDraft: Field.init(),
		gcpError: null,
		gcpCommandCopy: CopyButton.init(),
		request: FeatureRequest.init("cost_source"),
		githubInstallations: AsyncData.Idle(),
		githubRead: 0,
		githubAdding: null,
		githubRefusal: null,
		removeDialog: Dialog.init("cost-remove-source", "alert-dialog"),
		removeTarget: null,
		serviceLinks: AsyncData.Loading(),
		linkDialog: LinkDialog.init("cost-link-service"),
		sourceWrite: "Idle",
	}
	return chain<Model, Message>(
		{
			model,
			commands: [
				resolveCommand(model, context, "Load"),
				LoadChartRuntime(),
				Command.mapMessage(FilterSections.ReadRemembered(), (message) =>
					Message.GotFilterSectionsMessage({ message }),
				),
				...(isClerkAuthEnabled ? [ReadCostGrants()] : []),
				FetchCostServiceLinks(),
			],
		},
		(next) => requestSources(next, context, "Load"),
	)
}

const searchHref = (search: Search) => hrefOf(AppRoute.Cost({ search }))

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const liftAddDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, addDialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) => Message.GotAddDialogMessage({ message })),
})

/** The link dialog's step; a saved or removed link reads the links and the cost again. */
const liftLinkDialog = (model: Model, step: LinkDialog.Return, context: PageContext): Return => {
	const lifted: Return = {
		model: { ...model, linkDialog: step.model },
		commands: Command.mapMessages(step.commands ?? [], (message) =>
			Message.GotLinkDialogMessage({ message }),
		),
	}
	if (step.outMessage === undefined) return lifted
	// A read in flight was sent before the write: the re-read supersedes it.
	const reread = requestData(lifted.model, context, "Supersede")
	return {
		model: reread.model,
		commands: [...(lifted.commands ?? []), ...(reread.commands ?? []), FetchCostServiceLinks()],
		outMessage: toast("success", step.outMessage.toast),
	}
}

const liftRemoveDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, removeDialog: step.model },
	commands: Command.mapMessages(step.commands ?? [], (message) =>
		Message.GotRemoveDialogMessage({ message }),
	),
})

/** Nothing typed and no refusal on show: how the dialog opens and what it leaves behind. */
const clearedDialog = (model: Model): Model => ({
	...model,
	credentialDraft: Field.init(),
	credentialError: null,
	githubRefusal: null,
	vercelError: null,
	planetscaleError: null,
	gcpTableDraft: Field.init(),
	gcpError: null,
	request: FeatureRequest.init("cost_source"),
})

/**
 * A slot with nothing on show that keeps its key: the read after it is the key's next generation,
 * so an older read in flight cannot answer, and a failure has no earlier answer to stand beside.
 */
const emptied = <A>(slot: Keyed.Keyed<A, LoadFailure>): Keyed.Keyed<A, LoadFailure> => ({
	...Keyed.idle<A, LoadFailure>(),
	key: slot.key,
})

/**
 * The org's Vercel connection, read again each time the dialog turns to Vercel. The answer on
 * show is dropped first: the step never offers an add on a connection read before it was left,
 * and a read that fails says so.
 */
const requestVercelStatus = (model: Model, context: PageContext): Return =>
	applySteps<Model, Message>(model, [
		keyed(
			emptied(model.vercel),
			requestKey(context.orgId, "vercelCostStatus", {}),
			"Supersede",
			(vercel) => ({ vercel }),
			(key) => FetchVercelCostStatus({ key }),
		),
	])

/** The team on show, when it can be added: a token Vercel takes and no source yet. */
const addableVercelTeam = (model: Model): Option.Option<VercelCostTeam> =>
	Option.flatMap(AsyncData.getData(model.vercel.data), (status) => {
		const step = vercelStepOf(status)
		return step._tag === "Ready" ? Option.some(step.team) : Option.none()
	})

/** The org's PlanetScale connection, read again each time the dialog turns to PlanetScale, as Vercel's is. */
const requestPlanetScaleStatus = (model: Model, context: PageContext): Return =>
	applySteps<Model, Message>(model, [
		keyed(
			emptied(model.planetscale),
			requestKey(context.orgId, "planetScaleCostStatus", {}),
			"Supersede",
			(planetscale) => ({ planetscale }),
			(key) => FetchPlanetScaleCostStatus({ key }),
		),
	])

/** The organization on show, when it can be added: a grant that reads invoices and no source yet. */
const addablePlanetScaleOrganization = (model: Model): Option.Option<string> =>
	Option.flatMap(AsyncData.getData(model.planetscale.data), (status) => {
		const step = planetScaleStepOf(status)
		return step._tag === "Ready" ? Option.some(step.organization) : Option.none()
	})

/**
 * The org's GCP connections and exports, read again each time the dialog turns to Google Cloud, as
 * Vercel's connection is.
 */
const requestGcpStatus = (model: Model, context: PageContext): Return =>
	applySteps<Model, Message>(model, [
		keyed(
			emptied(model.gcp),
			requestKey(context.orgId, "gcpCostStatus", {}),
			"Supersede",
			(gcp) => ({ gcp }),
			(key) => FetchGcpCostStatus({ key }),
		),
	])

const openAdd = (model: Model, addStep: AddStep): Return =>
	model.sourceWrite !== "Idle"
		? { model }
		: // A dialog opened anew starts with no search; Back from a step keeps it.
			liftAddDialog(
				{ ...clearedDialog(model), providerSearch: "", addStep },
				Dialog.open(model.addDialog),
			)

/**
 * The sources and the window's reads again, after a write's own step: the reads name the org's
 * sources, so a removed one's cost would stay on the page until then. Superseding, so a reload
 * that started before the write cannot answer for them.
 */
const withReread = (step: Return, context: PageContext): Return =>
	chain<Model, Message>(
		chain<Model, Message>(step, (next) => requestSources(next, context, "Supersede")),
		(next) => requestData(next, context, "Supersede"),
	)

/**
 * The list on show without the source a removal just deleted: its row is gone at once, so no
 * refresh, late or failed, leaves actions on a source that no longer exists.
 */
const withoutSource = (model: Model, sourceId: CostSourceId | undefined): Model => ({
	...model,
	sources: {
		...model.sources,
		data: AsyncData.map(
			model.sources.data,
			(response) =>
				new CostSourcesResponse({
					sources: Arr.filter(response.sources, (source) => source.id !== sourceId),
				}),
		),
	},
})

const sourceOf = (model: Model, sourceId: CostSourceId): CostSourceSummary | undefined =>
	AsyncData.getData(model.sources.data).pipe(
		Option.flatMap(({ sources }) => Arr.findFirst(sources, (source) => source.id === sourceId)),
		Option.getOrUndefined,
	)

const decodeInstallationId = Schema.decodeUnknownOption(VcsInstallationId)

/** The public code of `GithubCostPermissionMissingError`: the organization lifts it in its GitHub App settings. */
export const GITHUB_PERMISSION_MISSING_CODE = "github_cost_permission_missing"

/**
 * The call that removes `source`: its pasted credential, the GitHub source of its installation,
 * the org's Vercel or PlanetScale source.
 */
const removeCommand = (source: CostSourceSummary): ReadonlyArray<Cmd> => {
	switch (source.provider) {
		case "openrouter":
		case "cloudflare":
		case "anthropic":
		case "openai":
		case "morph":
			return [CREDENTIAL_SOURCES[source.provider].delete()]
		case "github":
			return Arr.map(Option.toArray(decodeInstallationId(source.connectionRef)), (installationId) =>
				RemoveGithubCostSource({ installationId }),
			)
		case "vercel":
			return [RemoveVercelCostSource()]
		// The org has one PlanetScale connection, so one source at most: the call names none.
		case "planetscale":
			return [RemovePlanetScaleCostSource()]
		// The source's connection is the billing export it reads.
		case "gcp":
			return [RemoveGcpCostSource({ exportId: source.connectionRef })]
		// An AWS source leaves with its connection's Cost module, on the integration's page.
		case "aws":
			return []
	}
}

/** A removal answered: the confirm closes, and on success the source's row and cost leave the page. */
const removed = (model: Model, result: Result.Result<unknown, LoadFailure>, context: PageContext): Return => {
	const target = model.removeTarget
	// The cost on show includes the removed source's: it goes with the row, so the reads that
	// follow start empty and one that fails leaves no removed cost beside its error.
	const closed = liftRemoveDialog(
		Result.isSuccess(result)
			? withoutSource(
					{
						...model,
						sourceWrite: "Settling",
						totals: emptied(model.totals),
						timeseries: emptied(model.timeseries),
						breakdown: emptied(model.breakdown),
						facets: emptied(model.facets),
					},
					target?.id,
				)
			: { ...model, sourceWrite: "Idle" },
		Dialog.close(model.removeDialog),
	)
	return Result.match(result, {
		onFailure: (failure): Return => ({
			...closed,
			outMessage: toast("error", "Couldn't remove the source", failureMessage(failure)),
		}),
		onSuccess: (): Return =>
			withReread(
				{
					...closed,
					outMessage: toast(
						"success",
						`${target === null ? "Source" : COST_PROVIDERS[target.provider].name} removed`,
					),
				},
				context,
			),
	})
}

/** A source was added or its key replaced: the dialog closes, and the page reads what it now has. */
const added = (model: Model, title: string, description: string, context: PageContext): Return =>
	withReread(
		{
			...liftAddDialog(
				clearedDialog({ ...model, sourceWrite: "Settling", githubAdding: null }),
				Dialog.close(model.addDialog),
			),
			outMessage: toast("success", title, description),
		},
		context,
	)

/** Whether the org has `provider`'s source, which a saved credential then replaces the credential of. */
const hasSource = (model: Model, provider: CredentialProvider): boolean =>
	Option.exists(AsyncData.getData(model.sources.data), ({ sources }) =>
		Arr.some(sources, (source) => source.provider === provider),
	)

export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => {
	const search = wholeDaySearch(route.search)
	if (searchHref(model.search) === searchHref(search)) return { model }
	// Rows and series of another grouping are keys of another dimension: shown under the new one
	// they would take its labels and logos, so the table and chart wait on a skeleton instead.
	const next: Model =
		groupByOf(model.search) === groupByOf(search)
			? { ...model, search }
			: { ...model, search, breakdown: Keyed.idle(), timeseries: Keyed.idle() }
	return routeWindowStep(model.search, search, {
		resolve: (): Return => ({
			model: next,
			commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
		}),
		requestAll: (mode) => requestData(next, context, mode),
	})
}

// The presets are whole days in the reader's time zone, so a changed zone moves the window:
// resolve it again, which then requests the data, and never re-request the old window.
export const contextChanged = (model: Model, context: PageContext): Return => ({
	model,
	commands: [resolveCommand(model, context, "Load")],
})

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode }) =>
			requestData({ ...model, window, nowMs }, context, mode),
		// The sources' answer decides whether there is anything to read; a failed one reads nothing.
		CompletedLoadSources: ({ key, result }) =>
			requestData(
				{
					...model,
					sources: Keyed.accept(model.sources, key, result),
					// The list read after a write is in: its rows are the real ones again.
					sourceWrite:
						model.sourceWrite === "Settling" && key === model.sources.key
							? "Idle"
							: model.sourceWrite,
				},
				context,
				"Load",
			),
		CompletedLoadTotals: ({ key, result }) => ({
			model: { ...model, totals: Keyed.accept(model.totals, key, result) },
		}),
		CompletedLoadTimeseries: ({ key, result }) => ({
			model: { ...model, timeseries: Keyed.accept(model.timeseries, key, result) },
		}),
		CompletedLoadBreakdown: ({ key, result }) => ({
			model: { ...model, breakdown: Keyed.accept(model.breakdown, key, result) },
		}),
		ClickedReload: () => {
			const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
			return chain<Model, Message>(
				{
					model: reloaded,
					commands: [
						resolveCommand(reloaded, context, "Refresh"),
						CompleteReloadSpin({ version: reloaded.refreshVersion }),
						// A session read that failed left the grants unknown: Reload asks again.
						...(isClerkAuthEnabled ? [ReadCostGrants()] : []),
					],
				},
				(next) => requestSources(next, context, "Refresh"),
			)
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		ClickedResetTimeRange: () =>
			navigate(model, {
				...model.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: undefined,
			}),
		// `Load` asks again only for a read that failed; one that answered keeps its data.
		ClickedRetry: () => {
			const retried = chain<Model, Message>(requestSources(model, context, "Load"), (next) =>
				requestData(next, context, "Load"),
			)
			// The links are asked for again only when their read failed: one that answered stands.
			return AsyncData.isFailure(model.serviceLinks)
				? {
						...retried,
						model: { ...retried.model, serviceLinks: AsyncData.Loading() },
						commands: [...(retried.commands ?? []), FetchCostServiceLinks()],
					}
				: retried
		},
		// The defaults stay out of the URL.
		PickedGroupBy: ({ groupBy }) =>
			navigate(model, {
				...model.search,
				groupBy: groupBy === DEFAULT_GROUP_BY ? undefined : groupBy,
			}),
		ClickedSort: ({ sort }) =>
			navigate(model, { ...model.search, sort: sort === "cost" ? undefined : sort }),
		CompletedLoadFacets: ({ key, result }) => ({
			model: { ...model, facets: Keyed.accept(model.facets, key, result) },
		}),
		ToggledFacetValue: (filter) => navigate(model, toggledFilter(model.search, filter)),
		ClickedOnlyFacetValue: (filter) => navigate(model, onlyFilter(model.search, filter)),
		GotFilterSectionsMessage: ({ message: inner }) => {
			const next = FilterSections.update(model.filterSections, inner)
			return {
				model: { ...model, filterSections: next.model },
				commands: Command.mapMessages(next.commands ?? [], (sections) =>
					Message.GotFilterSectionsMessage({ message: sections }),
				),
			}
		},
		ClickedRemoveFilter: (filter) => navigate(model, withoutFilter(model.search, filter)),
		ClickedClearFilters: () => navigate(model, withoutFilters(model.search)),
		GotTimePickerMessage: ({ message: inner }) =>
			pickerStep(
				model,
				inner,
				(picker) => Message.GotTimePickerMessage({ message: picker }),
				// A typed or custom range of hours is refused the way one past the maximum is.
				(patch) =>
					isUnderADay(patch)
						? PageOutMessage.RequestedToast({
								type: "error",
								title: "Cost is read per whole day",
								description: "Pick a range of a day or more.",
							})
						: navigate(model, { ...model.search, ...patch }).outMessage,
				{ toastRejected: true },
			),
		GotChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.chart, inner)
			return {
				model: { ...model, chart: next.model },
				commands: Command.mapMessages(next.commands ?? [], (chart) =>
					Message.GotChartMessage({ message: chart }),
				),
			}
		},
		CompletedReadGrants: ({ grants }) => ({ model: { ...model, grants: grants ?? model.grants } }),
		CompletedLoadServiceLinks: ({ result }) => ({
			model: { ...model, serviceLinks: AsyncData.settle(model.serviceLinks, result) },
		}),
		ClickedLinkRow: ({ target }) =>
			liftLinkDialog(model, LinkDialog.open(model.linkDialog, target), context),
		GotLinkDialogMessage: ({ message: inner }) =>
			liftLinkDialog(model, LinkDialog.update(model.linkDialog, inner), context),
		ClickedAddSource: () => openAdd(model, "pick"),
		PickedProvider: ({ provider }) => ({ model: { ...clearedDialog(model), addStep: provider } }),
		ClickedBackToProviders: () =>
			model.sourceWrite === "Idle" && !model.request.isSending
				? { model: { ...clearedDialog(model), addStep: "pick" } }
				: { model },
		ClickedReplaceCredential: ({ provider }) => openAdd(model, provider),
		// The search that found nothing is usually the provider they wanted.
		ClickedRequestProvider: () =>
			model.sourceWrite !== "Idle"
				? { model }
				: {
						model: {
							...clearedDialog(model),
							addStep: "request",
							request: FeatureRequest.init("cost_source", model.providerSearch),
						},
					},
		GotRequestMessage: ({ message: inner }) => {
			const step = FeatureRequest.update(model.request, inner)
			const next: Return = {
				model: { ...model, request: step.model },
				commands: Command.mapMessages(step.commands ?? [], (message) =>
					Message.GotRequestMessage({ message }),
				),
			}
			if (step.outMessage === undefined) return next
			// Sent: the dialog closes and thanks them.
			const closed = liftAddDialog(clearedDialog(next.model), Dialog.close(model.addDialog))
			return {
				...closed,
				commands: [...(closed.commands ?? []), ...(next.commands ?? [])],
				outMessage: toast(
					"success",
					"Request sent",
					"Thanks. Requests decide which source Maple reads next.",
				),
			}
		},
		// A save in flight keeps the dialog: its answer decides whether it closes.
		GotAddDialogMessage: ({ message: inner }) => {
			if ((model.sourceWrite === "Saving" || model.request.isSending) && Dialog.isDismissal(inner))
				return { model }
			const step = Dialog.update(model.addDialog, inner)
			const lifted = liftAddDialog(model, step)
			return step.outMessage?._tag === "Closed"
				? { ...lifted, model: clearedDialog(lifted.model) }
				: lifted
		},
		GotCredentialDraftMessage: ({ message: inner }) =>
			model.sourceWrite === "Saving"
				? { model }
				: {
						model: {
							...model,
							credentialDraft: Field.update(model.credentialDraft, inner).model,
							// The refusal was about the credential that was there.
							credentialError: inner._tag === "ChangedValue" ? null : model.credentialError,
						},
					},
		SubmittedCredential: () => {
			const secret = Str.trim(model.credentialDraft.value)
			const step = model.addStep
			if (secret === "" || model.sourceWrite !== "Idle" || !isCredentialProvider(step)) {
				return { model }
			}
			const source = CREDENTIAL_SOURCES[step]
			// The request refuses a longer one before it is sent, which would leave the save unanswered.
			if (secret.length > source.field.maxLength) {
				return { model: { ...model, credentialError: source.field.tooLong } }
			}
			return {
				model: { ...model, sourceWrite: "Saving", credentialError: null },
				commands: [source.save(secret)],
			}
		},
		// A refused credential keeps the dialog open with the reason under the field.
		CompletedSaveCredential: ({ provider, result }) =>
			Result.match(result, {
				onFailure: (failure): Return => ({
					model: { ...model, sourceWrite: "Idle", credentialError: failureMessage(failure) },
				}),
				onSuccess: (): Return => {
					const source = CREDENTIAL_SOURCES[provider]
					return hasSource(model, provider)
						? added(
								model,
								source.replace.toast,
								"The next sync runs within a few minutes.",
								context,
							)
						: added(model, source.add.toast, "The first sync runs within a few minutes.", context)
				},
			}),
		ClickedAddGithub: () =>
			model.sourceWrite !== "Idle"
				? { model }
				: {
						model: {
							...clearedDialog(model),
							addStep: "github",
							githubInstallations: AsyncData.Loading(),
							githubRead: model.githubRead + 1,
						},
						commands: [FetchGithubCostInstallations({ request: model.githubRead + 1 })],
					},
		// An answer to a read the step has since replaced would show a list from before a later add.
		CompletedLoadGithubInstallations: ({ request, result }) =>
			request !== model.githubRead
				? { model }
				: {
						model: {
							...model,
							githubInstallations: Result.match(result, {
								onFailure: (failure) => AsyncData.fail(failure),
								onSuccess: (installations) => AsyncData.succeed(installations),
							}),
						},
					},
		ClickedAddGithubInstallation: ({ installationId }) =>
			model.sourceWrite !== "Idle"
				? { model }
				: {
						model: {
							...model,
							sourceWrite: "Saving",
							githubAdding: installationId,
							githubRefusal: null,
						},
						commands: [AddGithubCostSource({ installationId })],
					},
		// A refused add keeps the dialog open with GitHub's reason in the installation's row.
		CompletedAddGithubSource: ({ installationId, result }) =>
			Result.match(result, {
				onFailure: (failure): Return => ({
					model: {
						...model,
						sourceWrite: "Idle",
						githubAdding: null,
						githubRefusal: {
							installationId,
							message: failureMessage(failure),
							needsPermission: failure.code === GITHUB_PERMISSION_MISSING_CODE,
						},
					},
				}),
				onSuccess: (source): Return =>
					added(
						model,
						"GitHub added",
						`The first sync of ${source.accountLogin} runs within a few minutes.`,
						context,
					),
			}),
		ClickedAddVercel: () =>
			model.sourceWrite !== "Idle"
				? { model }
				: requestVercelStatus({ ...clearedDialog(model), addStep: "vercel" }, context),
		CompletedLoadVercelStatus: ({ key, result }) => ({
			model: { ...model, vercel: Keyed.accept(model.vercel, key, result) },
		}),
		// The add names the team on show: one connected since is refused, not added in its place.
		ClickedConfirmAddVercel: () =>
			Option.match(model.sourceWrite === "Idle" ? addableVercelTeam(model) : Option.none(), {
				onNone: (): Return => ({ model }),
				onSome: (team): Return => ({
					model: { ...model, sourceWrite: "Saving", vercelError: null },
					commands: [AddVercelCostSource({ teamId: team.id })],
				}),
			}),
		// A refused add keeps the dialog open with Vercel's reason under the team. When the reason
		// is that the connection changed, it is read again: the team on show is the one to add now.
		CompletedAddVercel: ({ result }) =>
			Result.match(result, {
				onFailure: (failure): Return => {
					const refused: Model = {
						...model,
						sourceWrite: "Idle",
						vercelError: failureMessage(failure),
					}
					return failure.code === CONNECTION_CHANGED_CODE
						? requestVercelStatus(refused, context)
						: { model: refused }
				},
				onSuccess: (): Return =>
					added(model, "Vercel added", "The first sync runs within a few minutes.", context),
			}),
		ClickedAddPlanetScale: () =>
			model.sourceWrite !== "Idle"
				? { model }
				: requestPlanetScaleStatus({ ...clearedDialog(model), addStep: "planetscale" }, context),
		CompletedLoadPlanetScaleStatus: ({ key, result }) => ({
			model: { ...model, planetscale: Keyed.accept(model.planetscale, key, result) },
		}),
		// The add names the organization on show: one bound since is refused, not added in its place.
		ClickedConfirmAddPlanetScale: () =>
			Option.match(
				model.sourceWrite === "Idle" ? addablePlanetScaleOrganization(model) : Option.none(),
				{
					onNone: (): Return => ({ model }),
					onSome: (organization): Return => ({
						model: { ...model, sourceWrite: "Saving", planetscaleError: null },
						commands: [AddPlanetScaleCostSource({ organization })],
					}),
				},
			),
		// A refused add keeps the dialog open with the reason under the organization, and reads the
		// connection again whatever the reason: a grant refused or an organization bound since both
		// leave the one on show stale, and a retry would send it again.
		CompletedAddPlanetScale: ({ result }) =>
			Result.match(result, {
				onFailure: (failure): Return =>
					requestPlanetScaleStatus(
						{
							...model,
							sourceWrite: "Idle",
							planetscaleError: {
								message: failureMessage(failure),
								needsReconnect: failure.code === PLANETSCALE_COST_RECONNECT_CODE,
							},
						},
						context,
					),
				onSuccess: (): Return =>
					added(model, "PlanetScale added", "The first sync runs within a few minutes.", context),
			}),
		ChangedProviderSearch: ({ value }) => ({ model: { ...model, providerSearch: value } }),
		ClickedAddGcp: () =>
			model.sourceWrite !== "Idle"
				? { model }
				: requestGcpStatus({ ...clearedDialog(model), addStep: "gcp" }, context),
		CompletedLoadGcpStatus: ({ key, result }) => ({
			model: { ...model, gcp: Keyed.accept(model.gcp, key, result) },
		}),
		PickedGcpConnector: ({ connectorId }) => ({ model: { ...model, gcpConnectorId: connectorId } }),
		GotGcpTableDraftMessage: ({ message: inner }) =>
			model.sourceWrite === "Saving"
				? { model }
				: {
						model: {
							...model,
							gcpTableDraft: Field.update(model.gcpTableDraft, inner).model,
							gcpError: inner._tag === "ChangedValue" ? null : model.gcpError,
						},
					},
		GotGcpCommandCopyMessage: ({ message: inner }) => {
			const next = CopyButton.update(model.gcpCommandCopy, inner)
			return {
				model: { ...model, gcpCommandCopy: next.model },
				commands: Command.mapMessages(next.commands ?? [], (copy) =>
					Message.GotGcpCommandCopyMessage({ message: copy }),
				),
			}
		},
		// The add names the connection on show; the API checks the table id and the connection again.
		SubmittedGcpExport: () => {
			const tableRef = Str.trim(model.gcpTableDraft.value)
			const connector = Option.flatMap(AsyncData.getData(model.gcp.data), (status) =>
				gcpConnectorOf(status, model.gcpConnectorId),
			)
			return model.sourceWrite !== "Idle" || tableRef === "" || Option.isNone(connector)
				? { model }
				: {
						model: { ...model, sourceWrite: "Saving", gcpError: null },
						commands: [AddGcpCostSource({ connectorId: connector.value.id, tableRef })],
					}
		},
		// A refused add keeps the dialog open with the reason under the field, and reads the
		// connections again: one deleted or switched off since is no longer offered.
		CompletedAddGcp: ({ result }) =>
			Result.match(result, {
				onFailure: (failure): Return =>
					requestGcpStatus(
						{ ...model, sourceWrite: "Idle", gcpError: failureMessage(failure) },
						context,
					),
				onSuccess: ({ export: source, created }): Return =>
					created
						? added(
								model,
								"Google Cloud added",
								`The first sync of billing account ${source.billingAccountId} runs within a few minutes.`,
								context,
							)
						: added(model, "Already added", `Maple reads ${source.tableRef} already.`, context),
			}),
		ClickedRemoveSource: ({ sourceId }) => {
			const target = sourceOf(model, sourceId)
			return model.sourceWrite !== "Idle" || target === undefined
				? { model }
				: liftRemoveDialog({ ...model, removeTarget: target }, Dialog.open(model.removeDialog))
		},
		GotRemoveDialogMessage: ({ message: inner }) =>
			model.sourceWrite === "Removing" && Dialog.isDismissal(inner)
				? { model }
				: liftRemoveDialog(model, Dialog.update(model.removeDialog, inner)),
		ClickedConfirmRemove: () => {
			const commands = model.removeTarget === null ? [] : removeCommand(model.removeTarget)
			return model.sourceWrite !== "Idle" || commands.length === 0
				? { model }
				: { model: { ...model, sourceWrite: "Removing" }, commands }
		},
		CompletedRemoveCredential: ({ result }) => removed(model, result, context),
		CompletedRemoveGithubSource: ({ result }) => removed(model, result, context),
		CompletedRemoveVercel: ({ result }) => removed(model, result, context),
		CompletedRemovePlanetScale: ({ result }) => removed(model, result, context),
		CompletedRemoveGcp: ({ result }) => removed(model, result, context),
		...chartEnvHandlers(model),
	})
