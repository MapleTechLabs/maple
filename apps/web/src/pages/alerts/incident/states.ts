/** The incident page's states, as the answers its reads give; the parity test draws each one. */
import * as Arr from "effect/Array"
import * as DateTime from "effect/DateTime"
import * as Num from "effect/Number"
import type { AlertDeliveryEventDocument, AlertRulePreviewResponse } from "@maple/domain/http"
import type {
	V2AlertIncidentEscalation,
	V2AlertIncidentEvent,
	V2AlertSilence,
	V2AnomalyIncident,
	V2AnomalyIncidentTimeseries,
	V2Investigation,
	V2Slo,
	V2SmartAlertsShadowDecision,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { AlertIncidentRow, AlertRuleRow, AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import type { CheckSummary } from "../model/shared/check-summary"
import {
	anomalyAlertIncidentId,
	anomalyIncidentRow,
	anomalyTimeseriesWire,
	anomalyWire,
	defaultAnomalyRuleRow,
} from "../model/shared/anomaly-test-fixtures"
import { runOf } from "../model/shared/escalation-test-fixtures"
import { pagedEvents } from "../model/shared/oncall-test-fixtures"
import { budgetIncidentRow, checkoutSlo } from "../model/shared/slo-test-fixtures"
import { incidentRow, INCIDENT_ID, NOW, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import { httpMonitor, MONITOR_RULE } from "../../../kit/uptime/test-monitors"
import { incidentChecks, incidentInvestigation, incidentPreview, incidentSilence } from "./fixture-wire"
import { smartAlertsRows } from "../../../lab/smart-alerts-fixture"

/** A read that answered, failed, or has not answered yet (`undefined`). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: string }> | undefined

export type IncidentAnswers = Readonly<{
	incidentId?: string | undefined
	/** `undefined` while the live rows have not arrived. */
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	states?: ReadonlyArray<AlertRuleStateRow> | undefined
	/** `undefined` until the session answers. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** Theme and chart runtime read. */
	isChartReady?: boolean | undefined
	preview?: Answer<AlertRulePreviewResponse> | undefined
	checks?: Answer<CheckSummary> | undefined
	deliveries?: Answer<ReadonlyArray<AlertDeliveryEventDocument>> | undefined
	activity?: Answer<ReadonlyArray<V2AlertIncidentEvent>> | undefined
	investigation?: Answer<V2Investigation | null> | undefined
	escalation?: Answer<V2AlertIncidentEscalation | null> | undefined
	silences?: Answer<ReadonlyArray<V2AlertSilence>> | undefined
	slos?: Answer<ReadonlyArray<V2Slo>> | undefined
	monitors?: Answer<ReadonlyArray<V2UptimeMonitor>> | undefined
	anomaly?: Answer<V2AnomalyIncident> | undefined
	anomalyTimeseries?: Answer<V2AnomalyIncidentTimeseries> | undefined
	smartAlertDecisions?: Answer<ReadonlyArray<V2SmartAlertsShadowDecision>> | undefined
	/** A dialog the header's buttons opened. */
	open?: "resolve" | "silence" | undefined
	aiCardGate?: "trial" | "no_plan" | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const ANALYST = Policy.grantsOf(["org:analyst"])
export const ADMIN = Policy.grantsOf(["org:admin"])

const ok = <A>(value: A) => ({ ok: value })
const failed = { failed: "The API is down" }
const minutesAgo = (minutes: number) =>
	DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(minutes, 60_000))))

/** Everything about the open p95 incident on rule 2 answered. */
export const LOADED: IncidentAnswers = {
	incidents: [incidentRow()],
	rules: [ruleRow(2)],
	states: [stateRow(2)],
	grants: ENGINEER,
	isChartReady: true,
	preview: ok(incidentPreview()),
	checks: ok(incidentChecks()),
	deliveries: ok([]),
	activity: ok([]),
	investigation: ok(null),
	escalation: ok(null),
	silences: ok([]),
}

const ACKED = { acknowledged_at: minutesAgo(1), acknowledged_by_name: "Dana Kim", acknowledged_via: "slack" }
const auditRule = ruleRow(2, { signal_type: "audit", name: "Members added" })
const auditRow = incidentRow({
	rule_name: "Members added",
	signal_type: "audit",
	comparator: "gte",
	threshold: 3,
	last_observed_value: 4,
	group_key: "__total__",
})
const uptimeRule = ruleRow(7, { signal_type: "uptime", name: "checkout-api" })
const uptimeRow = incidentRow({
	rule_id: MONITOR_RULE,
	rule_name: "checkout-api",
	signal_type: "uptime",
	group_key: "__total__",
})
const sloRow = budgetIncidentRow({ id: INCIDENT_ID, rule_id: ruleRow(2).id })
const SPIKE = {
	n: 3,
	ruleN: 7,
	severity: "critical",
	service: "checkout",
	environment: "production",
} as const
const anomalyBase: IncidentAnswers = {
	...LOADED,
	incidentId: anomalyAlertIncidentId(3),
	incidents: [anomalyIncidentRow(SPIKE)],
	rules: [defaultAnomalyRuleRow()],
}

export const INCIDENT_STATES: ReadonlyArray<readonly [string, IncidentAnswers]> = [
	["loading", {}],
	["not-found", { incidents: [] }],
	["loaded", LOADED],
	["chart-loading", { ...LOADED, isChartReady: false, preview: undefined }],
	["entries-loading", { ...LOADED, deliveries: undefined }],
	["entries-failed", { ...LOADED, deliveries: failed }],
	["preview-failed", { ...LOADED, preview: failed }],
	["rules-loading", { ...LOADED, rules: undefined, states: undefined }],
	["rule-deleted", { ...LOADED, rules: [] }],
	["no-session", { ...LOADED, grants: undefined }],
	["member", { ...LOADED, grants: MEMBER }],
	["analyst", { ...LOADED, grants: ANALYST }],
	["analyst-acknowledged", { ...LOADED, grants: ANALYST, incidents: [incidentRow(ACKED)] }],
	["acknowledged", { ...LOADED, incidents: [incidentRow(ACKED)] }],
	["resolved", { ...LOADED, incidents: [incidentRow({ status: "resolved", resolved_at: minutesAgo(5) })] }],
	["held", { ...LOADED, incidents: [incidentRow({ hold_reason: "no_data", held_since: minutesAgo(10) })] }],
	["silenced", { ...LOADED, silences: ok([incidentSilence()]) }],
	["silences-failed", { ...LOADED, silences: failed }],
	["investigation", { ...LOADED, investigation: ok(incidentInvestigation()) }],
	["analyst-investigation", { ...LOADED, grants: ANALYST, investigation: ok(incidentInvestigation()) }],
	["escalation", { ...LOADED, escalation: ok(runOf("active")) }],
	[
		"paged",
		{ ...LOADED, activity: ok(pagedEvents(INCIDENT_ID, toEpochMs(incidentRow().first_triggered_at))) },
	],
	["resolve-dialog", { ...LOADED, open: "resolve" }],
	["silence-dialog", { ...LOADED, open: "silence" }],
	["audit-admin", { ...LOADED, grants: ADMIN, incidents: [auditRow], rules: [auditRule] }],
	["audit-member", { ...LOADED, grants: MEMBER, incidents: [auditRow], rules: [auditRule] }],
	[
		"cost-budget",
		{
			...LOADED,
			incidents: [
				incidentRow({
					rule_name: "AWS production",
					signal_type: "cost_budget",
					group_key: "__total__",
				}),
			],
			rules: [ruleRow(2, { signal_type: "cost_budget", name: "AWS production" })],
		},
	],
	["uptime", { ...LOADED, incidents: [uptimeRow], rules: [uptimeRule] }],
	[
		"uptime-linked",
		{ ...LOADED, incidents: [uptimeRow], rules: [uptimeRule], monitors: ok([httpMonitor()]) },
	],
	[
		"slo-budget",
		{
			...LOADED,
			incidents: [sloRow],
			rules: [ruleRow(2, { signal_type: "slo_burn_rate" })],
			slos: ok([checkoutSlo({ alert_rule_id: sloRow.rule_id })]),
		},
	],
	[
		"anomaly",
		{
			...anomalyBase,
			anomaly: ok(anomalyWire(3, "error_spike", "critical", "checkout")),
			anomalyTimeseries: ok(anomalyTimeseriesWire("error_spike")),
		},
	],
	["anomaly-loading", anomalyBase],
	[
		"maple-ai",
		{
			...LOADED,
			incidents: [
				incidentRow({
					rule_name: "Maple AI Alerts",
					signal_type: "smart_alert",
					severity: "critical",
					peak_severity: "critical",
					group_key: "checkout-api",
					group_label: "checkout-api",
					labels_json: { service: "checkout-api", reason: "severe_errors, http_5xx" },
					threshold: 2,
					last_observed_value: 2,
				}),
			],
			rules: [ruleRow(2, { signal_type: "smart_alert", name: "Maple AI Alerts" })],
			smartAlertDecisions: ok(
				Arr.map(smartAlertsRows().slice(0, 3), (row) =>
					row.decision === "page"
						? {
								...row,
								evidence: {
									signal: "errors",
									metric: "error rate",
									unit: "ratio" as const,
									value: 0.142,
									baseline: 0.004,
									sample_count: 12480,
									window_minutes: 5,
									target: "POST /v1/checkout",
								},
							}
						: row.decision === "update"
							? {
									...row,
									evidence: {
										signal: "latency",
										metric: "p95 latency",
										unit: "ms" as const,
										value: 2840,
										baseline: 210,
										sample_count: 9320,
										window_minutes: 5,
										target: "POST /v1/checkout",
									},
								}
							: row,
				),
			),
		},
	],
	["ai-card-gate", { ...LOADED, aiCardGate: "trial" }],
]
