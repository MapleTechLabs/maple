// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/anomalies/$incidentId`: one anomaly incident, its evidence, its linked issue and its triage. */
import type { AnomalyIncidentDocument } from "@maple/domain/http"
import { AnomalyIncidentId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Command, Component, Mount, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { LoadChartRuntime, ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { anomalyIncidentFromV2 } from "../../../data/anomaly-incidents"
import { pollTicks } from "../../../data/poll"
import { alertsHref } from "../../../page/kit/alert-links"
import { AppRoute, hrefOf } from "../../../route"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { ANOMALY_CHART_TOKENS } from "../../kit/AnomalyEvidence"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { CONTEXT_RAIL, NO_RAILS } from "../../outbox"
import { DetailTitleSkeleton } from "../../kit/DetailHeader"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import {
	GetAnomalyIncident,
	GetAnomalyTimeseries,
	GetErrorIssue,
	ListLinkableIssues,
} from "../../queries/anomalies"
import { ReadSessionGrants } from "../../queries/session-grants"
import { anomaliesHref, crumbOf, investigationPayload, isNotFound } from "./derive"
import { LinkIssueDialog } from "./LinkDialog"
import {
	AnomalyMessage,
	CreateInvestigation,
	ReadClock,
	RefreshAnomaly,
	ResolveIncident,
	SetIncidentIssue,
} from "./messages"
import { AnomalyTitle, Body, HeaderActions, type Loaded, resolveDescription, Sidebar } from "./view"

export const AnomalyProps = nativePageProps({ incidentId: AnomalyIncidentId })
type AnomalyProps = typeof AnomalyProps.Type

const Busy = Schema.NullOr(Schema.Literals(["resolve", "link", "unlink", "investigate"]))

export const AnomalyDef = Html.component({
	name: "AnomalyPage",
	props: AnomalyProps,
	model: Schema.Struct({
		/** `Date.now()`, read on entry and on each live tick. */
		nowMs: Schema.Number,
		busy: Busy,
		resolveOpen: Schema.Boolean,
		linkOpen: Schema.Boolean,
		linkAllServices: Schema.Boolean,
		linkQuery: Schema.String,
		linkOpening: Schema.Number,
		chart: Chart.Model,
		chartRuntime: ChartRuntime,
		themeColors: Schema.NullOr(ThemeColors),
	}),
	message: AnomalyMessage,
	queries: {
		incident: {
			query: GetAnomalyIncident,
			args: ({ props }) => ({ orgId: props.context.orgId, id: props.incidentId }),
		},
		timeseries: {
			query: GetAnomalyTimeseries,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.incident)
					? { orgId: props.context.orgId, id: props.incidentId }
					: undefined,
		},
		/** Read once the incident names an issue. */
		linkedIssue: {
			query: GetErrorIssue,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.incident) && queries.incident.value.error_issue_id !== null
					? { orgId: props.context.orgId, id: queries.incident.value.error_issue_id }
					: undefined,
		},
		/** The link dialog's issues, read while it is open. */
		linkIssues: {
			query: ListLinkableIssues,
			dropPrevious: true,
			args: ({ props, model, queries }) =>
				model.linkOpen && AsyncResult.isSuccess(queries.incident)
					? {
							orgId: props.context.orgId,
							serviceName: model.linkAllServices ? null : queries.incident.value.service_name,
						}
					: undefined,
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof AnomalyDef.view>[0]>[0]["queries"]

type PageState =
	| { readonly _tag: "Loading" }
	| { readonly _tag: "NotFound" }
	| { readonly _tag: "Failed"; readonly failure: LoadFailure }
	| { readonly _tag: "Loaded"; readonly incident: AnomalyIncidentDocument }

const failedState = (failure: LoadFailure): PageState =>
	isNotFound(failure) ? { _tag: "NotFound" } : { _tag: "Failed", failure }

const pageStateOf = (incident: Queries["incident"]): PageState =>
	AsyncResult.matchWithError(incident, {
		onInitial: (): PageState => ({ _tag: "Loading" }),
		onError: failedState,
		onDefect: (defect) => failedState(toLoadFailure(defect)),
		onSuccess: (result): PageState => ({ _tag: "Loaded", incident: anomalyIncidentFromV2(result.value) }),
	})

const incidentOf = (incident: Queries["incident"]): Option.Option<AnomalyIncidentDocument> =>
	AsyncResult.isSuccess(incident) ? Option.some(anomalyIncidentFromV2(incident.value)) : Option.none()

/** The viewer's grants: every permission without Clerk, else the session's once it answers. */
const grantsOf = (requiresSession: boolean, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!requiresSession ? Policy.allPermissions : AsyncResult.isSuccess(grants) ? (grants.value ?? []) : []

const breadcrumbsOf = (state: PageState): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Alerts", href: alertsHref({}) },
	{ label: "Anomalies", href: anomaliesHref(state._tag === "Loaded" ? state.incident.status : null) },
	{
		label:
			state._tag === "Loaded"
				? crumbOf(state.incident)
				: state._tag === "NotFound"
					? "Not found"
					: state._tag === "Failed"
						? "Error"
						: "Loading…",
	},
]

/** While the incident is open, a tick every 15 seconds reads the clock and the incident again. */
const liveRefresh = (isOpen: boolean) =>
	Subscription.make("live", isOpen, (open) =>
		open
			? pollTicks(Duration.seconds(15)).pipe(
					Stream.mapEffect(() =>
						Effect.map(Clock.currentTimeMillis, (nowMs) =>
							AnomalyMessage.TickedLiveRefresh({ nowMs }),
						),
					),
				)
			: Stream.empty,
	)

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

type AnomalyModel = Parameters<Parameters<typeof AnomalyDef.view>[0]>[1]

/** The Model on entry: nothing open, the clock and chart runtime not read yet. */
export const ENTRY_MODEL: AnomalyModel = {
	nowMs: 0,
	busy: null,
	resolveOpen: false,
	linkOpen: false,
	linkAllServices: false,
	linkQuery: "",
	linkOpening: 0,
	chart: Chart.init(),
	chartRuntime: { _tag: "Loading" },
	themeColors: null,
}

/** Loads the chart library once, answering with the page's messages. */
export const loadChartRuntime = () =>
	LoadChartRuntime.make({}).pipe(
		Command.map((loaded) =>
			loaded._tag === "CompletedLoadChartRuntime"
				? AnomalyMessage.CompletedLoadChartRuntime()
				: AnomalyMessage.FailedLoadChartRuntime({ reason: loaded.reason }),
		),
	)

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const anomalyPageImpl: Parameters<typeof AnomalyDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadClock.make({}), loadChartRuntime()),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		TickedLiveRefresh: ($, { nowMs }) => $.evolve({ nowMs }).run(RefreshAnomaly.make({})),
		ClickedRetry: ($) => $.run(RefreshAnomaly.make({})),
		ClickedInvestigate: ($) =>
			$.model.busy !== null
				? $.model
				: Option.match(incidentOf($.queries.incident), {
						onNone: () => $.model,
						onSome: (incident) =>
							$.evolve({ busy: "investigate" }).run(
								CreateInvestigation.make({ payload: investigationPayload(incident) }),
							),
					}),
		SucceededInvestigate: ($, { id }) =>
			$.evolve({ busy: null }).run(
				Navigate.make({ url: hrefOf(AppRoute.Investigation({ id, search: {} })), isReplace: false }),
			),
		FailedInvestigate: ($, { failure }) =>
			$.evolve({ busy: null }).run(toast("error", "Couldn't open investigation", failure.message)),
		ClickedResolve: ($) => $.evolve({ resolveOpen: true }),
		// Escape or Cancel; while the resolve runs the dialog stays.
		ClosedResolveDialog: ($) => ($.model.busy !== null ? $.model : $.evolve({ resolveOpen: false })),
		ClickedConfirmResolve: ($) =>
			$.model.busy !== null
				? $.model
				: $.evolve({ busy: "resolve" }).run(ResolveIncident.make({ id: $.props.incidentId })),
		// The write's `invalidates` re-reads the incident.
		SucceededResolve: ($) =>
			$.evolve({ busy: null, resolveOpen: false }).run(toast("success", "Anomaly resolved")),
		FailedResolve: ($, { failure }) =>
			$.evolve({ busy: null }).run(toast("error", "Resolve failed", failure.message)),
		ClickedLinkIssue: ($) => $.evolve({ linkOpen: true, linkQuery: "", linkOpening: (n) => n + 1 }),
		ClosedLinkDialog: ($) => $.evolve({ linkOpen: false }),
		TypedLinkQuery: ($, { query }) => $.evolve({ linkQuery: query }),
		ToggledLinkScope: ($) => $.evolve({ linkAllServices: (all) => !all }),
		ClickedUnlink: ($) =>
			$.model.busy !== null
				? $.model
				: $.evolve({ busy: "unlink" }).run(
						SetIncidentIssue.make({ id: $.props.incidentId, issueId: null }),
					),
		SelectedLinkIssue: ($, { issueId }) =>
			$.model.busy !== null
				? $.model
				: $.evolve({ busy: "link" }).run(SetIncidentIssue.make({ id: $.props.incidentId, issueId })),
		SucceededSetIssue: ($, { issueId }) =>
			issueId === null
				? $.evolve({ busy: null }).run(toast("success", "Issue unlinked"))
				: $.evolve({ busy: null, linkOpen: false }).run(toast("success", "Linked to issue")),
		FailedSetIssue: ($, { issueId, failure }) =>
			$.evolve({ busy: null }).run(
				toast("error", issueId === null ? "Unlink failed" : "Link failed", failure.message),
			),
		CompletedLoadChartRuntime: ($) => $.evolve({ chartRuntime: { _tag: "Ready" } }),
		FailedLoadChartRuntime: ($, { reason }) => $.evolve({ chartRuntime: { _tag: "Failed", reason } }),
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: colors }),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const state = pageStateOf($.queries.incident)
		return [
			reportBreadcrumbs(breadcrumbsOf(state)),
			// The context rail is drawn once the incident loads.
			reportRails(state._tag === "Loaded" ? CONTEXT_RAIL : NO_RAILS),
			liveRefresh(state._tag === "Loaded" && state.incident.status === "open"),
		]
	},
	view: (h, model) => {
		const state = pageStateOf(h.queries.incident)
		const timeZone = h.props.context.timeZone
		const page = (() => {
			switch (state._tag) {
				case "Loaded": {
					const loaded: Loaded = {
						incident: state.incident,
						grants: grantsOf(h.props.context.requiresSession, h.queries.grants),
						isBusy: model.busy !== null,
						busy: model.busy,
						nowMs: model.nowMs,
						timeZone,
					}
					return DashboardPage(
						h,
						{
							titleContent: AnomalyTitle(h, state.incident),
							actions: HeaderActions(h, loaded, h.props.context.aiCardGate),
							rightPanel: Sidebar(h, loaded),
							rails: railSheetsOf(h.props, AnomalyMessage.ClosedRailSheet()),
						},
						[
							Body(
								h,
								loaded,
								{
									chart: model.chart,
									timeseries: h.queries.timeseries,
									colors: model.themeColors,
									chartRuntime: model.chartRuntime,
								},
								h.queries.linkedIssue,
							),
							LinkIssueDialog(h, {
								open: model.linkOpen,
								opening: model.linkOpening,
								incident: state.incident,
								issues: h.queries.linkIssues,
								query: model.linkQuery,
								allServices: model.linkAllServices,
								nowMs: model.nowMs,
								timeZone,
							}),
							ConfirmDialog(h, {
								id: "anomaly-resolve",
								open: model.resolveOpen,
								onClose: AnomalyMessage.ClosedResolveDialog(),
								tone: "default",
								hasIcon: false,
								title: "Resolve this anomaly?",
								description: resolveDescription(state.incident),
								confirmLabel: "Resolve",
								isPending: model.busy !== null,
								onConfirm: AnomalyMessage.ClickedConfirmResolve(),
							}),
						],
					)
				}
				case "NotFound":
					return DashboardPage(h, {}, [
						ResourceNotFound(h, {
							title: "Anomaly not found",
							description: "It may have been pruned, or the link is stale.",
							back: { href: anomaliesHref(null), label: "Back to anomalies" },
						}),
					])
				case "Failed":
					return DashboardPage(h, {}, [
						ErrorState(h, {
							failure: state.failure,
							title: "Couldn't load anomaly",
							onRetry: AnomalyMessage.ClickedRetry(),
						}),
					])
				case "Loading":
					return DashboardPage(h, { titleContent: DetailTitleSkeleton(h, false) }, [
						h.div
							.class("space-y-4")
							.children(
								Skeleton(h, { className: "h-5 w-2/3" }),
								Skeleton(h, { className: "h-64 w-full" }),
								Skeleton(h, { className: "h-32 w-full" }),
							),
					])
			}
		})()
		return h.div
			.class("contents")
			.onMount(
				ResolveThemeColors({ tokens: ANOMALY_CHART_TOKENS }).pipe(
					Mount.map((message) => AnomalyMessage.ResolvedThemeColors({ colors: message.colors })),
				),
			)
			.children(page)
	},
}

export const AnomalyPageNoDeps = AnomalyDef.make(anomalyPageImpl)

export const AnomalyPage = AnomalyPageNoDeps.pipe(
	Component.provide([
		GetAnomalyIncident.layer,
		GetAnomalyTimeseries.layer,
		GetErrorIssue.layer,
		ListLinkableIssues.layer,
		ReadSessionGrants.layer,
		RefreshAnomaly.layer,
		CreateInvestigation.layer,
		ResolveIncident.layer,
		SetIncidentIssue.layer,
		...appRequestsLayer,
	]),
)
