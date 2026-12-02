// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/cost`: what the org's cloud and AI accounts billed each day, by provider and service. */
import { Component } from "@effect/ui"
import type { CostSourceSummary } from "@maple/domain/http"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr } from "effect"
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
	RefreshCostAfterLink,
	RefreshCostAfterWrite,
	ResolveCostWindow,
	RetryCostReads,
} from "../../../queries/cost-page"
import { ReadSessionGrants } from "../../../queries/session-grants"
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

const LinkDialog = (h: H, model: CostModel, orgId: string) =>
	LinkDialogNoDeps(h, {
		key: `link-${model.linkOpening}`,
		props: { orgId, open: model.linkOpen, target: model.linkTarget },
		onEmit: (event) =>
			event._tag === "ChangedLinks" ? Msg.ChangedLinks({ toast: event.toast }) : Msg.ClosedLinkDialog(),
	})

/** Everything the parts read, gathered once per render. */
export const viewOf = (props: CostProps, model: CostModel, queries: Queries): CostView => {
	const window = valueOf(queries.window)
	return {
		model,
		search: searchOf(props),
		sources: sourcesOf(model, queries.sources),
		window: window?.window ?? null,
		nowMs: window?.nowMs ?? 0,
		timeZone: props.context.timeZone,
		totals: queries.totals,
		timeseries: queries.timeseries,
		breakdown: queries.breakdown,
		facets: queries.facets,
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
			LinkDialog(h, model, orgId),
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
