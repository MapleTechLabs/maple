// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The alert incident, rule and hub pages' reads: an incident's deliveries, activity, escalation and
 * investigation, a rule's preview and recorded checks, the org's silences, SLOs and monitors, and
 * an anomaly rule's evidence. Live rows (incidents, rules, states) come from `./overview`.
 */
import {
	AlertDeliveryEventDocument,
	AlertIncidentId,
	AlertRuleId,
	AlertRulePreviewResponse,
	AnomalyIncidentId,
	IsoDateTimeString,
} from "@maple/domain/http"
import {
	V2AlertIncidentEscalation,
	V2AlertIncidentEvent,
	V2AlertRulePreviewParams,
	V2AlertSilence,
	V2AnomalyIncident,
	V2AnomalyIncidentTimeseries,
	V2Investigation,
	V2Slo,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../platform/api-clients"
import { CheckSummary, fetchCheckSummary } from "../pages/alerts/model/shared/check-summary"
import { listDeliveries, listIncidentActivity } from "../pages/alerts/model/shared/commands"
import { retrieveIncidentEscalation } from "../pages/alerts/model/shared/escalation-chains"
import { fetchPreview, PreviewFailure } from "../pages/alerts/model/shared/preview"
import { listActiveSilences } from "../pages/alerts/model/shared/silences"
import { listSlos } from "../pages/alerts/model/shared/slo-commands"
import { listMonitors } from "../kit/uptime/commands"
import { AlertRuleReadsTag } from "./alert-rule"
import { SlosTag } from "./alerts"

/** Every read of the org's silences; a silence write invalidates it. */
export const SilencesTag = Query.Tag("alert-silences")
/** Every read of an incident's investigation; starting one invalidates it. */
export const InvestigationsTag = Query.Tag("alert-investigations")
/** Every read of uptime monitors. */
export const MonitorsTag = Query.Tag("uptime-monitors")

const IncidentArgs = { orgId: Schema.String, incidentId: AlertIncidentId }

/** The org's active and scheduled silences. */
export class ListActiveSilences extends Query.Service<ListActiveSilences>()("maple/ListActiveSilences", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2AlertSilence),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SilencesTag],
}) {
	static readonly layer = this.toLayer(() => listActiveSilences)
}

/** What the incident delivered, to whom and how it went. */
export class ListIncidentDeliveries extends Query.Service<ListIncidentDeliveries>()(
	"maple/ListIncidentDeliveries",
	{
		args: IncidentArgs,
		success: Schema.Array(AlertDeliveryEventDocument),
		error: LoadFailure,
		staleTime: "30 seconds",
	},
) {
	static readonly layer = this.toLayer(({ incidentId }) => listDeliveries(incidentId))
}

/**
 * The incident's acknowledgements and pages. Keyed on what moves them (`version` holds the
 * acknowledgement, status, severity, last page and the escalation's steps sent).
 */
export class ListIncidentActivity extends Query.Service<ListIncidentActivity>()(
	"maple/ListIncidentActivity",
	{
		args: { ...IncidentArgs, version: Schema.String },
		success: Schema.Array(V2AlertIncidentEvent),
		error: LoadFailure,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ incidentId }) => listIncidentActivity(incidentId))
}

/** The incident's latest escalation run, `null` without one; keyed like the activity. */
export class RetrieveIncidentEscalation extends Query.Service<RetrieveIncidentEscalation>()(
	"maple/RetrieveIncidentEscalation",
	{
		args: { ...IncidentArgs, version: Schema.String },
		success: Schema.NullOr(V2AlertIncidentEscalation),
		error: LoadFailure,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ incidentId }) => retrieveIncidentEscalation(incidentId))
}

/** The incident's investigation, `null` before one is started. */
export class IncidentInvestigation extends Query.Service<IncidentInvestigation>()(
	"maple/IncidentInvestigation",
	{
		args: IncidentArgs,
		success: Schema.NullOr(V2Investigation),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(({ incidentId }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const page = yield* client.investigations.list({
				query: { incident_kind: "alert", incident_id: incidentId, limit: 1 },
			})
			return page.data[0] ?? null
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The rule's query replayed over a range. */
export class RulePreview extends Query.Service<RulePreview>()("maple/RulePreview", {
	args: { orgId: Schema.String, payload: V2AlertRulePreviewParams },
	success: AlertRulePreviewResponse,
	error: PreviewFailure,
	staleTime: "1 minute",
	// The rule page's Reload reads it again, a custom range included.
	tags: [AlertRuleReadsTag],
}) {
	static readonly layer = this.toLayer(({ payload }) => fetchPreview(payload))
}

/** What the evaluator recorded for a rule over a range. */
export class RuleChecksSummary extends Query.Service<RuleChecksSummary>()("maple/RuleChecksSummary", {
	args: { orgId: Schema.String, ruleId: AlertRuleId, since: IsoDateTimeString, until: IsoDateTimeString },
	success: CheckSummary,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ ruleId, since, until }) =>
		fetchCheckSummary(ruleId, since, until).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The org's SLOs. */
export class ListSlos extends Query.Service<ListSlos>()("maple/ListSlos", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2Slo),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [SlosTag],
	persist: true,
}) {
	static readonly layer = this.toLayer(() => listSlos.pipe(Effect.mapError(toLoadFailure)))
}

/** The org's uptime monitors. */
export class ListMonitors extends Query.Service<ListMonitors>()("maple/ListUptimeMonitors", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2UptimeMonitor),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [MonitorsTag],
}) {
	static readonly layer = this.toLayer(() => listMonitors.pipe(Effect.mapError(toLoadFailure)))
}

/** An anomaly rule's anomaly, keyed on its alert incident's moves (`version`). */
export class AlertAnomaly extends Query.Service<AlertAnomaly>()("maple/AlertAnomaly", {
	args: { orgId: Schema.String, id: AnomalyIncidentId, version: Schema.String },
	success: V2AnomalyIncident,
	error: LoadFailure,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.anomalies.getIncident({ params: { id } })
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The anomaly's signal around it, with its baseline and threshold; keyed like `AlertAnomaly`. */
export class AlertAnomalyTimeseries extends Query.Service<AlertAnomalyTimeseries>()(
	"maple/AlertAnomalyTimeseries",
	{
		args: { orgId: Schema.String, id: AnomalyIncidentId, version: Schema.String },
		success: V2AnomalyIncidentTimeseries,
		error: LoadFailure,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return yield* client.anomalies.getIncidentTimeseries({ params: { id }, query: {} })
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}
