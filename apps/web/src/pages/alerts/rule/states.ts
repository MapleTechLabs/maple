/** The rule page's states, as the answers its reads give; the parity test draws each one. */
import * as Num from "effect/Number"
import * as DateTime from "effect/DateTime"
import type {
	AlertCheckDocument,
	AlertDeliveryEventDocument,
	AlertRulePreviewResponse,
} from "@maple/domain/http"
import type { V2AlertFlow, V2AlertSilence } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type {
	AlertDestinationRow,
	AlertIncidentRow,
	AlertRuleRow,
	AlertRuleStateRow,
} from "@maple/web-data/collections/alerts"
import { anomalyIncidentRow, scopedAnomalyRuleRow } from "../model/shared/anomaly-test-fixtures"
import { destinationRow, incidentRow, NOW, ruleRow, stateRow } from "../../../kit/alert-test-rows"
import type { AlertRuleSearch } from "../../../route/search"
import {
	bareRulePage,
	type ChecksPage,
	RULE_CHECKS,
	ruleCheck,
	rulePage,
	rulePreview,
	ruleSilence,
	SQL_CHECKS,
} from "./fixture-wire"

/** A read that answered, failed, or has not answered yet (`undefined`). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: string }> | undefined

/** What the viewer did on the page before it was drawn. */
export type RuleUi = Readonly<{
	stateFilter?: "all" | "open" | "resolved" | undefined
	checkStatusFilter?: "all" | "breached" | "healthy" | "skipped" | "error" | undefined
	signalSource?: "preview" | "checks" | undefined
	/** The diagnosis panel opened or closed by hand (`undefined` follows the verdict). */
	isDiagnosisOpen?: boolean | undefined
	isShowingAllStages?: boolean | undefined
	/** A rail bucket picked, with the checks its own read answered. */
	bucket?: Readonly<{ index: number; checks: ReadonlyArray<AlertCheckDocument> }> | undefined
}>

export type RuleAnswers = Readonly<{
	/** Rule `n`'s id (2 by default). */
	ruleN?: number | undefined
	/** The rule id itself, for a rule whose id is not one of `ruleId(n)`'s. */
	ruleId?: string | undefined
	search?: typeof AlertRuleSearch.Type | undefined
	/** `undefined` while the live rows have not arrived. */
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	states?: ReadonlyArray<AlertRuleStateRow> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	/** `undefined` until the session answers. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** Theme and chart runtime read. */
	isChartReady?: boolean | undefined
	checks?: Answer<ChecksPage> | undefined
	preview?: Answer<AlertRulePreviewResponse> | undefined
	deliveries?: Answer<ReadonlyArray<AlertDeliveryEventDocument>> | undefined
	silences?: Answer<ReadonlyArray<V2AlertSilence>> | undefined
	/** The org is in the `alertFlows` rollout, and what its flows read answered. */
	hasAlertFlows?: boolean | undefined
	flows?: Answer<ReadonlyArray<V2AlertFlow>> | undefined
	ui?: RuleUi | undefined
	/** The Silence dialog, opened from the header. */
	open?: "silence" | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const ANALYST = Policy.grantsOf(["org:analyst"])

const ok = <A>(value: A) => ({ ok: value })
const failed = { failed: "The API is down" }
const MINUTE = 60_000
const HOUR = Num.multiply(60, MINUTE)
const iso = (msBefore: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, msBefore)))

const RULE = ruleRow(2, { name: "Payment p95 latency" })

/** Rule 2, healthy and quiet, with every read answered. */
export const LOADED: RuleAnswers = {
	rules: [RULE],
	incidents: [],
	states: [stateRow(2)],
	destinations: [destinationRow()],
	grants: ENGINEER,
	isChartReady: true,
	checks: ok(rulePage()),
	preview: ok(rulePreview()),
	deliveries: ok([]),
	silences: ok([]),
}

const BREACHING_STATE = stateRow(2, {
	consecutive_breaches: 4,
	consecutive_healthy: 0,
	last_status: "breached",
	last_value: 1700,
})
const FIRING: RuleAnswers = {
	...LOADED,
	incidents: [incidentRow({ rule_name: RULE.name })],
	states: [BREACHING_STATE],
}

/** A rule's past incidents: acknowledged fast, acknowledged late, and never acknowledged. */
export const HISTORY: ReadonlyArray<AlertIncidentRow> = [
	incidentRow({
		rule_name: RULE.name,
		acknowledged_at: iso(Num.multiply(106, MINUTE)),
		acknowledged_by_name: "Dana Kim",
		acknowledged_via: "web",
		first_acknowledged_at: iso(Num.multiply(106, MINUTE)),
	}),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000002",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(Num.multiply(26, HOUR)),
		resolved_at: iso(Num.multiply(25, HOUR)),
		first_acknowledged_at: iso(Num.subtract(Num.multiply(26, HOUR), Num.multiply(40, 1000))),
		last_observed_value: 1210,
	}),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000003",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(Num.multiply(Num.multiply(3, 24), HOUR)),
		resolved_at: iso(Num.subtract(Num.multiply(Num.multiply(3, 24), HOUR), Num.multiply(2, HOUR))),
		first_acknowledged_at: iso(
			Num.subtract(Num.multiply(Num.multiply(3, 24), HOUR), Num.multiply(65, MINUTE)),
		),
		last_observed_value: 2390,
		error_issue_id: "0199a00e-0000-7000-8000-000000000001",
	}),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000004",
		rule_name: RULE.name,
		status: "resolved",
		first_triggered_at: iso(Num.multiply(Num.multiply(5, 24), HOUR)),
		resolved_at: iso(Num.subtract(Num.multiply(Num.multiply(5, 24), HOUR), Num.multiply(12, MINUTE))),
		last_observed_value: 905,
	}),
]

const GROUPED_RULE = ruleRow(2, { name: "Payment p95 latency", group_by: `["service.name"]` })
const groupState = (group: string, fields: Parameters<typeof stateRow>[1] = {}) =>
	stateRow(2, { group_key: group, ...fields })

const SQL_RULE = ruleRow(2, {
	name: "Failed checkouts",
	signal_type: "raw_query",
	threshold: 10,
	raw_query_sql:
		"select count() as value from traces where service_name = 'checkout' and status_code = 'Error' and timestamp > now() - interval 5 minute",
	slowed_interval_minutes: 5,
})

const BUILDER_RULE = ruleRow(2, {
	name: "Checkout spans",
	signal_type: "builder_query",
	threshold: 500,
	query_builder_draft_json: {
		id: "q1",
		name: "A",
		dataSource: "traces",
		aggregation: "count",
		whereClause: 'service.name = "checkout"',
		addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
		groupBy: [],
	},
})

const ANOMALY_RULE = scopedAnomalyRuleRow()
const ANOMALY: RuleAnswers = {
	...LOADED,
	ruleId: ANOMALY_RULE.id,
	rules: [ANOMALY_RULE],
	states: [stateRow(8, { group_key: "__total__", last_value: 2 })],
	incidents: [
		anomalyIncidentRow({
			n: 1,
			ruleN: 8,
			severity: "critical",
			service: "checkout",
			environment: "production",
		}),
		anomalyIncidentRow({
			n: 3,
			ruleN: 8,
			severity: "warning",
			service: "checkout",
			environment: "staging",
			status: "resolved",
		}),
	],
	checks: ok(bareRulePage([])),
	preview: undefined,
}

export const RULE_STATES: ReadonlyArray<readonly [string, RuleAnswers]> = [
	["loading", {}],
	["not-found", { ...LOADED, rules: [] }],
	["loaded", LOADED],
	["firing", FIRING],
	[
		"held",
		{
			...FIRING,
			incidents: [
				incidentRow({
					rule_name: RULE.name,
					hold_reason: "no_data",
					held_since: iso(Num.multiply(20, MINUTE)),
				}),
			],
		},
	],
	["disabled", { ...LOADED, rules: [ruleRow(2, { name: RULE.name, enabled: false })] }],
	["no-destinations", { ...LOADED, rules: [ruleRow(2, { name: RULE.name, destination_ids_json: [] })] }],
	["chart-loading", { ...LOADED, isChartReady: false, preview: undefined }],
	["preview-failed", { ...LOADED, preview: failed }],
	["checks-loading", { ...LOADED, checks: undefined }],
	["checks-failed", { ...LOADED, checks: failed }],
	["checks-empty", { ...LOADED, checks: ok(bareRulePage([])) }],
	["checks-more", { ...LOADED, checks: ok(rulePage(RULE_CHECKS, "cursor-2")) }],
	["checks-breached", { ...FIRING, ui: { checkStatusFilter: "breached" } }],
	["signal-checks", { ...FIRING, ui: { signalSource: "checks" } }],
	[
		"bucket",
		{
			...FIRING,
			ui: {
				bucket: { index: 58, checks: [ruleCheck(2, { status: "breached", observedValue: 1700 })] },
			},
		},
	],
	["diagnosis-closed", { ...FIRING, ui: { isDiagnosisOpen: false } }],
	["diagnosis-open", { ...LOADED, ui: { isDiagnosisOpen: true } }],
	["diagnosis-all-steps", { ...FIRING, ui: { isShowingAllStages: true } }],
	[
		"grouped",
		{
			...FIRING,
			rules: [GROUPED_RULE],
			states: [
				groupState("checkout", {
					last_status: "breached",
					consecutive_breaches: 4,
					last_value: 1700,
				}),
				groupState("payments"),
				groupState("search"),
			],
		},
	],
	["raw-sql", { ...LOADED, rules: [SQL_RULE], checks: ok(bareRulePage(SQL_CHECKS)), preview: undefined }],
	["builder-query", { ...LOADED, rules: [BUILDER_RULE] }],
	["silenced", { ...FIRING, silences: ok([ruleSilence()]) }],
	["silences-failed", { ...LOADED, silences: failed }],
	["silence-dialog", { ...LOADED, open: "silence" }],
	["analyst", { ...LOADED, grants: ANALYST }],
	["no-session", { ...LOADED, grants: undefined }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 06:00:00", endTime: "2026-10-01 12:00:00" } },
	],
	["history", { ...LOADED, search: { tab: "history" }, incidents: HISTORY }],
	[
		"history-fired",
		{ ...LOADED, search: { tab: "history" }, incidents: HISTORY, ui: { stateFilter: "open" } },
	],
	["history-loading", { ...LOADED, search: { tab: "history" }, incidents: undefined }],
	["history-empty", { ...LOADED, search: { tab: "history" } }],
	[
		"history-resolved-empty",
		{ ...LOADED, search: { tab: "history" }, incidents: [], ui: { stateFilter: "resolved" } },
	],
	["anomaly", ANOMALY],
]
