// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/cost`: what the org's cloud and AI accounts billed each day, by provider and service. */
import { Component } from "effect/ui"
import type { CostSourceSummary } from "@maple/domain/http"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { FILTER_RAIL, NO_RAILS } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	GetCostBreakdown,
	GetCostFacets,
	GetCostTimeseries,
	GetCostTotals,
	ListCostServiceLinks,
	ListCostSources,
	ListGithubCostInstallations,
	ListRecentServiceNames,
	ReadGcpCostStatus,
	ReadPlanetScaleCostStatus,
	ReadVercelCostStatus,
	readKey,
	RefreshCostAfterLink,
	RefreshCostAfterWrite,
	ResolveCostWindow,
	RetryCostReads,
} from "../../../queries/cost-page"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { groupByOf } from "../shared/derive"
import { isCredentialProvider } from "../shared/providers"
import { CredentialStepNoDeps, SaveCostCredential } from "./add-source/CredentialStep"
import { AddGcpCostSource, GcpStepNoDeps } from "./add-source/GcpStep"
import { AddGithubCostSource, GithubStepNoDeps } from "./add-source/GithubStep"
import type { StepEvents } from "./add-source/parts"
import { PickStep } from "./add-source/PickStep"
import { AddPlanetScaleCostSource, PlanetScaleStepNoDeps } from "./add-source/PlanetScaleStep"
import { RequestStepNoDeps, SendCostSourceRequest } from "./add-source/RequestStep"
import { AddVercelCostSource, VercelStepNoDeps } from "./add-source/VercelStep"
import {
	COST_BREADCRUMBS,
	CostDef,
	type CostModel,
	type CostProps,
	ENTRY_MODEL,
	grantsOf,
	type Queries,
	searchOf,
	sourcesOf,
	valueOf,
} from "./def"
import { ReadTopology } from "../../../queries/deployments"
import { LinkDialogNoDeps, PutCostServiceLink, RemoveCostServiceLink } from "./link-dialog/LinkDialog"
import { CostMessage as Msg, ReadCostFilterSections, RemoveCostSource } from "./messages"
import { costUpdate } from "./update"
import { CostFrame, RemoveSourceDialog, showsData } from "./view"
import type { CostView, H } from "./view-state"

/** A step's report, as the page's message. */
const fromStep = (event: StepEvents): Msg =>
	event._tag === "ClickedBack"
		? Msg.ClickedBackToProviders()
		: event._tag === "RequestedClose"
			? Msg.ClosedAddDialog()
			: event._tag === "ChangedSaving"
				? Msg.ChangedAddSaving({ isSaving: event.isSaving })
				: Msg.AddedSource({ title: event.title, description: event.description })

/** The add-source dialog on its step; each step draws the dialog, and a new opening restarts it. */
const AddSourceDialog = (
	h: H,
	model: CostModel,
	orgId: string,
	sources: ReadonlyArray<CostSourceSummary>,
) => {
	const step = model.addStep
	const key = `${step}-${model.addOpening}`
	const props = { orgId, open: model.addOpen, opening: model.addOpening }
	switch (step) {
		case "pick":
			return PickStep(
				h,
				{ open: model.addOpen, search: model.providerSearch, sources },
				{
					onSearch: (value) => Msg.ChangedProviderSearch({ value }),
					onPick: (picked) => Msg.PickedStep({ step: picked }),
					onRequest: Msg.ClickedRequestProvider(),
					onClose: Msg.ClosedAddDialog(),
				},
			)
		case "request":
			return RequestStepNoDeps(h, {
				key,
				props: { ...props, subject: model.providerSearch },
				onEmit: (event) =>
					event._tag === "Sent"
						? Msg.SentRequest()
						: event._tag === "ClickedBack"
							? Msg.ClickedBackToProviders()
							: event._tag === "RequestedClose"
								? Msg.ClosedAddDialog()
								: Msg.ChangedAddSaving({ isSaving: event.isSaving }),
			})
		case "github":
			return GithubStepNoDeps(h, { key, props, onEmit: fromStep })
		case "vercel":
			return VercelStepNoDeps(h, { key, props, onEmit: fromStep })
		case "planetscale":
			return PlanetScaleStepNoDeps(h, { key, props, onEmit: fromStep })
		case "gcp":
			return GcpStepNoDeps(h, { key, props, onEmit: fromStep })
		default:
			return isCredentialProvider(step)
				? CredentialStepNoDeps(h, {
						key,
						props: {
							...props,
							provider: step,
							isReplacing: Arr.some(sources, (source) => source.provider === step),
						},
						onEmit: fromStep,
					})
				: null
	}
}

const LinkDialog = (h: H, model: CostModel, orgId: string, canReadDeployments: boolean) =>
	LinkDialogNoDeps(h, {
		key: `link-${model.linkOpening}`,
		props: { orgId, canReadDeployments, open: model.linkOpen, target: model.linkTarget },
		onEmit: (event) =>
			event._tag === "ChangedLinks" ? Msg.ChangedLinks({ toast: event.toast }) : Msg.ClosedLinkDialog(),
	})

/**
 * A window read as the page shows it: its answer only under the key it was read for. Under another
 * key it reads as loading, or as its failure, never with the other grouping's or generation's rows.
 */
const currentRead = <A>(
	result: AsyncResult.AsyncResult<{ readonly key: string; readonly value: A }, LoadFailure>,
	key: string,
): AsyncResult.AsyncResult<A, LoadFailure> => {
	const shown = Option.getOrNull(AsyncResult.value(result))
	if (shown === null || shown.key === key) return AsyncResult.map(result, (answer) => answer.value)
	return AsyncResult.matchWithError(result, {
		onInitial: () => AsyncResult.initial(true),
		onError: (failure, whole) => (whole.waiting ? AsyncResult.initial(true) : AsyncResult.fail(failure)),
		onDefect: (defect) => AsyncResult.fail(toLoadFailure(defect)),
		onSuccess: () => AsyncResult.initial(true),
	})
}

/** Everything the parts read, gathered once per render. */
export const viewOf = (props: CostProps, model: CostModel, queries: Queries): CostView => {
	const window = valueOf(queries.window)
	const groupBy = groupByOf(searchOf(props))
	const plain = readKey({ generation: model.readGeneration })
	const grouped = readKey({ generation: model.readGeneration, groupBy })
	return {
		model,
		search: searchOf(props),
		sources: sourcesOf(model, queries.sources),
		window: window?.window ?? null,
		nowMs: window?.nowMs ?? 0,
		timeZone: props.context.timeZone,
		totals: currentRead(queries.totals, plain),
		timeseries: currentRead(queries.timeseries, grouped),
		breakdown: currentRead(queries.breakdown, grouped),
		facets: currentRead(queries.facets, plain),
		links: queries.links,
		grants: grantsOf(props, queries.grants),
		theme: AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null,
	}
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const costImpl: Parameters<typeof CostDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL(initFilterSections())).run(ReadCostFilterSections()),
	update: costUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs(COST_BREADCRUMBS),
		// The rail is drawn once there is cost to filter.
		reportRails(
			showsData(viewOf($.props, $.model, $.queries), $.queries.sources) ? FILTER_RAIL : NO_RAILS,
		),
	],
	view: (h, model) => {
		const v = viewOf(h.props, model, h.queries)
		const orgId = h.props.context.orgId
		return CostFrame(h, v, h.queries.sources, railSheetsOf(h.props, Msg.ClosedRailSheet()), [
			AddSourceDialog(h, model, orgId, v.sources),
			RemoveSourceDialog(h, v),
			LinkDialog(
				h,
				model,
				orgId,
				h.props.context.canReadDeployments === true && h.props.context.pinnedNamespace === null,
			),
		])
	},
}

export const CostPageNoDeps = CostDef.make(costImpl)

/** Every read and write the page and its dialogs use, real. */
export const costLayers = [
	ResolveCostWindow.layer,
	ListCostSources.layer,
	GetCostTotals.layer,
	GetCostTimeseries.layer,
	GetCostBreakdown.layer,
	GetCostFacets.layer,
	ListCostServiceLinks.layer,
	ReadSessionGrants.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RetryCostReads.layer,
	RefreshCostAfterWrite.layer,
	RefreshCostAfterLink.layer,
	RemoveCostSource.layer,
	ListGithubCostInstallations.layer,
	ReadVercelCostStatus.layer,
	ReadPlanetScaleCostStatus.layer,
	ReadGcpCostStatus.layer,
	ListRecentServiceNames.layer,
	ReadTopology.layer,
	SaveCostCredential.layer,
	AddGithubCostSource.layer,
	AddVercelCostSource.layer,
	AddPlanetScaleCostSource.layer,
	AddGcpCostSource.layer,
	SendCostSourceRequest.layer,
	PutCostServiceLink.layer,
	RemoveCostServiceLink.layer,
] as const

export const CostPage = CostPageNoDeps.pipe(Component.provide([...costLayers, ...appRequestsLayer]))
