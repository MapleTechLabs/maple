/** `/alerts/incidents/$incidentId`: one alert incident, its signal, timeline and the actions on it. */
import { V2AlertIncident } from "@maple/domain/http/v2"
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import * as Chart from "@maple/views/charts/chart"
import { Number as Num, Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { CONTEXT_RAIL, NO_RAILS } from "../../../outbox"
import { AppRoute, hrefOf } from "../../../route"
import {
	appRequestsLayer,
	CloseRailSheet,
	Navigate,
	ReconnectOrgCollections,
	toast,
} from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import {
	AlertAnomaly,
	AlertAnomalyTimeseries,
	IncidentInvestigation,
	ListActiveSilences,
	ListIncidentActivity,
	ListIncidentDeliveries,
	ListMonitors,
	ListSlos,
	RetrieveIncidentEscalation,
	RuleChecksSummary,
	RulePreview,
} from "../../../queries/alerts-core"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListIncidentSmartAlertDecisions } from "../../../queries/smart-alerts"
import { Scope } from "../silence-dialog/form"
import { SaveSilence } from "../silence-dialog/messages"
import { investigationPayload, minuteOf, silenceScopeOf } from "./derive"
import {
	CreateInvestigation,
	IncidentMessage as Msg,
	ReadClock,
	ResolveIncident,
	SetAcknowledged,
	TrackAcknowledged,
} from "./messages"
import {
	activityVersion,
	anomalyVersion,
	breadcrumbsOf,
	escalationVersion,
	INCIDENT_CHART_TOKENS,
	INCIDENTS_LOAD_TIMEOUT_MS,
	isPageInFlight,
	rowVersionOf,
	RULES_LOAD_TIMEOUT_MS,
	stateOf,
	viewOf,
} from "./state"
import { IncidentPageView } from "./view"

export const IncidentProps = nativePageProps({ incidentId: Schema.String })
export type IncidentProps = typeof IncidentProps.Type

const RowPatch = Schema.Struct({
	incident: V2AlertIncident,
	kind: Schema.Literals(["acknowledged", "resolved"]),
	rowUpdatedAt: Schema.String,
})

export const IncidentDef = Html.component({
	name: "AlertIncidentPage",
	props: IncidentProps,
	model: Schema.Struct({
		/** The wall clock to the minute, read on entry and again when the incident's row moves. */
		nowMs: Schema.NullOr(Schema.Number),
		/** The clock as read, not floored: a silence created this minute is already in force. */
		clockMs: Schema.NullOr(Schema.Number),
		/** An acknowledgement or resolve the API answered, shown until the synced row moves. */
		patch: Schema.NullOr(RowPatch),
		/** The synced row's version last seen; a change reads the clock again. */
		rowVersion: Schema.NullOr(Schema.String),
		/** The escalation's steps sent last seen; a new step re-reads the activity. */
		stepsSent: Schema.NullOr(Schema.Number),
		/** Bumped to read the escalation or the activity again when nothing in the row moved. */
		escalationRefresh: Schema.Number,
		activityRefresh: Schema.Number,
		isUpdatingAcknowledgement: Schema.Boolean,
		resolveOpen: Schema.Boolean,
		isResolving: Schema.Boolean,
		isStartingInvestigation: Schema.Boolean,
		silenceOpen: Schema.Boolean,
		/** Counts the openings: each one is a fresh form. */
		silenceOpening: Schema.Number,
		silenceScope: Schema.NullOr(Scope),
		chart: Chart.Model,
		anomalyChart: Chart.Model,
	}),
	message: Msg,
	queries: {
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: INCIDENTS_LOAD_TIMEOUT_MS }),
			onChange: () => Msg.ChangedIncidentRows(),
		},
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
		},
		states: { query: AlertRuleStateRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: INCIDENT_CHART_TOKENS }) },
		silences: { query: ListActiveSilences, args: ({ props }) => ({ orgId: props.context.orgId }) },
		deliveries: {
			query: ListIncidentDeliveries,
			args: ($) =>
				Option.match(viewOf($), {
					onNone: () => undefined,
					onSome: ({ incident }) => ({ orgId: $.props.context.orgId, incidentId: incident.id }),
				}),
		},
		investigation: {
			query: IncidentInvestigation,
			args: ($) =>
				Option.match(viewOf($), {
					onNone: () => undefined,
					onSome: ({ incident }) => ({ orgId: $.props.context.orgId, incidentId: incident.id }),
				}),
		},
		escalation: {
			query: RetrieveIncidentEscalation,
			args: ($) =>
				Option.match(viewOf($), {
					onNone: () => undefined,
					onSome: ({ incident }) => ({
						orgId: $.props.context.orgId,
						incidentId: incident.id,
						version: escalationVersion(incident, $.model.escalationRefresh),
					}),
				}),
			onChange: () => Msg.ChangedEscalation(),
		},
		activity: {
			query: ListIncidentActivity,
			args: ($) =>
				Option.match(viewOf($), {
					onNone: () => undefined,
					onSome: ({ incident }) => ({
						orgId: $.props.context.orgId,
						incidentId: incident.id,
						version: activityVersion(incident, $.model.activityRefresh),
					}),
				}),
		},
		checks: {
			query: RuleChecksSummary,
			args: ($) =>
				Option.getOrUndefined(
					Option.map(
						Option.flatMap(viewOf($), (view) => view.checksQuery),
						(query) => ({ orgId: $.props.context.orgId, ...query }),
					),
				),
		},
		preview: {
			query: RulePreview,
			args: ($) =>
				Option.getOrUndefined(
					Option.map(
						Option.flatMap(viewOf($), (view) => view.payload),
						(payload) => ({ orgId: $.props.context.orgId, payload }),
					),
				),
		},
		slos: {
			query: ListSlos,
			args: ($) =>
				Option.exists(viewOf($), ({ incident }) => incident.signalType === "slo_burn_rate")
					? { orgId: $.props.context.orgId }
					: undefined,
		},
		monitors: {
			query: ListMonitors,
			args: ($) =>
				Option.exists(viewOf($), ({ incident }) => incident.signalType === "uptime")
					? { orgId: $.props.context.orgId }
					: undefined,
		},
		anomaly: {
			query: AlertAnomaly,
			args: ($) =>
				Option.getOrUndefined(
					Option.flatMap(viewOf($), ({ incident }) =>
						Option.map(Option.fromNullishOr(incident.anomalyIncidentId), (id) => ({
							orgId: $.props.context.orgId,
							id,
							version: anomalyVersion(incident),
						})),
					),
				),
		},
		anomalyTimeseries: {
			query: AlertAnomalyTimeseries,
			args: ($) =>
				Option.getOrUndefined(
					Option.flatMap(viewOf($), ({ incident }) =>
						Option.map(Option.fromNullishOr(incident.anomalyIncidentId), (id) => ({
							orgId: $.props.context.orgId,
							id,
							version: anomalyVersion(incident),
						})),
					),
				),
		},
		smartAlertDecisions: {
			query: ListIncidentSmartAlertDecisions,
			args: ($) =>
				Option.getOrUndefined(
					Option.flatMap(viewOf($), ({ incident }) => {
						if (
							incident.signalType !== "smart_alert" ||
							$.props.context.canReadSmartAlerts !== true
						)
							return Option.none()
						const service = incident.labels?.service ?? incident.groupLabel ?? incident.groupKey
						if (service === null || service === "") return Option.none()
						return Option.some({
							orgId: $.props.context.orgId,
							service,
							since: incident.firstTriggeredAt,
							until: incident.resolvedAt,
							version: anomalyVersion(incident),
						})
					}),
				),
		},
	},
})

export type IncidentModel = Parameters<Parameters<typeof IncidentDef.view>[0]>[1]

/** The Model on entry: the clock not read yet, nothing open. */
export const ENTRY_MODEL: IncidentModel = {
	nowMs: null,
	clockMs: null,
	patch: null,
	rowVersion: null,
	stepsSent: null,
	escalationRefresh: 0,
	activityRefresh: 0,
	isUpdatingAcknowledgement: false,
	resolveOpen: false,
	isResolving: false,
	isStartingInvestigation: false,
	silenceOpen: false,
	silenceOpening: 0,
	silenceScope: null,
	chart: Chart.init(),
	anomalyChart: Chart.init(),
}

/** The minute clock while the incident is open, so a silence badge ends on time. */
const clockTicks = (isOpen: boolean) =>
	Subscription.make("clock", isOpen, (open) =>
		open
			? pollTicks(Duration.minutes(1)).pipe(
					Stream.mapEffect(() =>
						Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedClock({ nowMs })),
					),
				)
			: Stream.empty,
	)

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const incidentPageImpl: Parameters<typeof IncidentDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs: minuteOf(nowMs), clockMs: nowMs }),
		TickedClock: ($, { nowMs }) => {
			const escalation = $.queries.escalation
			const run = AsyncResult.isSuccess(escalation) ? escalation.value : null
			// A step that only pages people changes no synced row, so the clock re-reads a run once its step is due.
			const isDue =
				run !== null &&
				run.status === "active" &&
				run.next_step_at !== null &&
				toEpochMs(run.next_step_at) <= nowMs
			return $.evolve({
				clockMs: nowMs,
				escalationRefresh: (n) => (isDue ? Num.increment(n) : n),
				// The activity while a page is still on its way.
				activityRefresh: (n) => (isPageInFlight($.queries.activity) ? Num.increment(n) : n),
			})
		},
		ChangedIncidentRows: ($) => {
			const version = rowVersionOf($.queries.incidents, $.props.incidentId)
			const isMoved = $.model.rowVersion !== null && version !== null && version !== $.model.rowVersion
			const next = $.evolve({ rowVersion: version })
			return isMoved ? next.run(ReadClock.make({})) : next
		},
		ChangedEscalation: ($) => {
			const escalation = $.queries.escalation
			const stepsSent = AsyncResult.isSuccess(escalation)
				? (escalation.value?.steps_sent ?? null)
				: null
			const before = $.model.stepsSent
			const isNewStep = before !== null && stepsSent !== null && stepsSent !== before
			return $.evolve({ stepsSent, activityRefresh: (n) => (isNewStep ? Num.increment(n) : n) })
		},
		ClickedAcknowledge: ($, { acknowledged }) =>
			$.model.isUpdatingAcknowledgement
				? $.model
				: Option.match(viewOf($), {
						onNone: () => $.model,
						onSome: ({ incident }) =>
							$.evolve({ isUpdatingAcknowledgement: true }).run(
								SetAcknowledged.make({ incidentId: incident.id, acknowledged }),
							),
					}),
		SucceededAcknowledge: ($, { acknowledged, incident }) => {
			const next = $.evolve({
				isUpdatingAcknowledgement: false,
				patch: Option.getOrNull(
					Option.map(stateOf($).row, (row) => ({
						incident,
						kind: "acknowledged" as const,
						rowUpdatedAt: row.updated_at,
					})),
				),
			})
			return acknowledged ? next.run(TrackAcknowledged.make({})) : next
		},
		FailedAcknowledge: ($, { acknowledged, failure }) =>
			$.evolve({ isUpdatingAcknowledgement: false }).run(
				toast(
					"error",
					acknowledged
						? "Couldn't acknowledge the incident"
						: "Couldn't unacknowledge the incident",
					failure.message,
				),
			),
		ClickedResolve: ($) => $.evolve({ resolveOpen: true }),
		// Escape and Cancel are ignored while the resolve runs.
		ClosedResolveDialog: ($) => ($.model.isResolving ? $.model : $.evolve({ resolveOpen: false })),
		ClickedConfirmResolve: ($) =>
			$.model.isResolving
				? $.model
				: Option.match(viewOf($), {
						onNone: () => $.model,
						onSome: ({ incident }) =>
							$.evolve({ isResolving: true }).run(
								ResolveIncident.make({ incidentId: incident.id }),
							),
					}),
		SucceededResolve: ($, { incident }) =>
			$.evolve({
				isResolving: false,
				resolveOpen: false,
				patch: Option.getOrNull(
					Option.map(stateOf($).row, (row) => ({
						incident,
						kind: "resolved" as const,
						rowUpdatedAt: row.updated_at,
					})),
				),
			}).run(toast("success", "Incident resolved", "Everyone it notified gets the all-clear.")),
		FailedResolve: ($, { failure }) =>
			$.evolve({ isResolving: false }).run(
				toast("error", "Couldn't resolve the incident", failure.message),
			),
		ClickedInvestigate: ($) => {
			if ($.model.isStartingInvestigation) return $.model
			const anomaly = $.queries.anomaly
			// Readings kept on screen while newer evidence loads are not sent as facts.
			const readings = AsyncResult.isSuccess(anomaly) && !anomaly.waiting ? anomaly.value : null
			return Option.match(viewOf($), {
				onNone: () => $.model,
				onSome: ({ incident }) =>
					$.evolve({ isStartingInvestigation: true }).run(
						CreateInvestigation.make({ payload: investigationPayload(incident, readings) }),
					),
			})
		},
		SucceededInvestigate: ($, { id }) =>
			$.evolve({ isStartingInvestigation: false }).run(
				Navigate.make({ url: hrefOf(AppRoute.Investigation({ id, search: {} })), isReplace: false }),
			),
		FailedInvestigate: ($, { failure }) =>
			$.evolve({ isStartingInvestigation: false }).run(
				toast("error", "Couldn't start investigation", failure.message),
			),
		// The rule decides whether one group or the whole rule is silenced, so wait for it.
		ClickedSilence: ($) =>
			stateOf($).rules === null
				? $.model
				: Option.match(viewOf($), {
						onNone: () => $.model,
						onSome: (view) =>
							$.evolve({
								silenceOpen: true,
								silenceOpening: (n) => Num.increment(n),
								silenceScope: silenceScopeOf(view),
							}),
					}),
		ClosedSilence: ($) => $.evolve({ silenceOpen: false }),
		// The silences read again (the save invalidates them), and the clock, so the badge shows.
		CreatedSilence: ($) =>
			$.evolve({ silenceOpen: false }).run(toast("success", "Alerts silenced"), ReadClock.make({})),
		FailedSilence: ($, { message }) => $.run(toast("error", "Couldn't silence alerts", message)),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		GotAnomalyChartMessage: ($, { message }) =>
			$.evolve({ anomalyChart: Chart.update($.model.anomalyChart, message) }),
		ClickedReconnect: ($) => $.run(ReconnectOrgCollections.make({})),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => {
		const view = viewOf($)
		return [
			reportBreadcrumbs(breadcrumbsOf($)),
			// The rail is drawn once the incident is known.
			reportRails(Option.isSome(view) ? CONTEXT_RAIL : NO_RAILS),
			clockTicks(Option.exists(view, ({ incident }) => incident.status === "open")),
		]
	},
	view: (h, model) => IncidentPageView(h, model),
}

export const IncidentPageNoDeps = IncidentDef.make(incidentPageImpl)

/** The page's reads and writes, without the app requests (the island and the lab add theirs). */
export const incidentDataLayers = [
	AlertIncidentRows.layer,
	AlertRuleRows.layer,
	AlertRuleStateRows.layer,
	ReadSessionGrants.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	ListActiveSilences.layer,
	ListIncidentDeliveries.layer,
	IncidentInvestigation.layer,
	RetrieveIncidentEscalation.layer,
	ListIncidentActivity.layer,
	RuleChecksSummary.layer,
	RulePreview.layer,
	ListSlos.layer,
	ListMonitors.layer,
	AlertAnomaly.layer,
	AlertAnomalyTimeseries.layer,
	ListIncidentSmartAlertDecisions.layer,
	SetAcknowledged.layer,
	ResolveIncident.layer,
	TrackAcknowledged.layer,
	CreateInvestigation.layer,
	SaveSilence.layer,
] as const

export const IncidentPage = IncidentPageNoDeps.pipe(
	Component.provide([...incidentDataLayers, ...appRequestsLayer]),
)
