/** The alerts hub's states, as the answers its reads give and what the viewer did; both versions draw each one. */
import type { AlertDeliveryEventDocument } from "@maple/domain/http"
import type {
	V2AlertFlow,
	V2AlertMaintenanceWindow,
	V2AlertSilence,
	V2EscalationChain,
	V2OnCallSchedule,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Option } from "effect"
import type {
	AlertDestinationRow,
	AlertIncidentRow,
	AlertRuleRow,
	AlertRuleStateRow,
} from "@maple/web-data/collections/alerts"
import {
	anomalyIncidentRow,
	defaultAnomalyRuleRow,
	scopedAnomalyRuleRow,
} from "../../../model/alerts/shared/anomaly-test-fixtures"
import { chainDestinations, populatedChains } from "../../../model/alerts/shared/escalation-test-fixtures"
import {
	populatedWindows,
	silenceOf,
	silencesWithWindows,
	weeklyWindow,
} from "../../../model/alerts/shared/maintenance-test-fixtures"
import { windowPublicId } from "../../../model/alerts/shared/maintenance-windows"
import { oncallMembers, populatedSchedules } from "../../../model/alerts/shared/oncall-test-fixtures"
import type { OrgMember } from "../../../model/alerts/shared/org-members"
import type { SloListRow } from "../../../model/alerts/shared/slo-commands"
import { checkoutSlo, searchSlo, sloStatus } from "../../../model/alerts/shared/slo-test-fixtures"
import {
	destinationRow,
	type HubAt,
	incidentRow,
	NOW,
	ruleRow,
	stateRow,
} from "../../../model/kit/alert-test-rows"
import { downMonitor, httpMonitor, pausedMonitor } from "../../../model/kit/uptime/test-monitors"
import type { ServiceNamespaces } from "./uptime-groups"

/** A read that answered, failed (its message), or has not answered yet (`undefined`). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: string }> | undefined

/** A dialog or menu the viewer opened, on the first row its section lists. */
export type HubOpen =
	| "new-destination"
	| "edit-destination"
	| "delete-destination"
	| "delete-monitor"
	| "delete-chain"
	| "delete-chain-in-use"
	| "delete-schedule"
	| "delete-window"
	| "new-window"
	| "edit-window"
	| "silence"

export type HubAnswers = Readonly<{
	at?: HubAt | undefined
	/** `undefined`: not synced yet. */
	rules?: ReadonlyArray<AlertRuleRow> | undefined
	states?: ReadonlyArray<AlertRuleStateRow> | undefined
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	/** The rules or incidents sync stopped or stalled before its first rows. */
	isSyncFailed?: boolean | undefined
	/** The destinations sync stopped or stalled before its first rows (even if rules/incidents are live). */
	isDestinationsSyncFailed?: boolean | undefined
	/** Plain-HTTP `/v2` fallback answers when live sync is unavailable. */
	rulesSnapshot?:
		| Answer<Readonly<{ rules: ReadonlyArray<AlertRuleRow>; states: ReadonlyArray<AlertRuleStateRow> }>>
		| undefined
	incidentsSnapshot?: Answer<ReadonlyArray<AlertIncidentRow>> | undefined
	destinationsSnapshot?: Answer<ReadonlyArray<AlertDestinationRow>> | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	audience?: "analyst" | undefined
	deliveries?: Answer<ReadonlyArray<AlertDeliveryEventDocument>>
	routingDeliveries?: Answer<ReadonlyArray<AlertDeliveryEventDocument>>
	monitors?: Answer<ReadonlyArray<V2UptimeMonitor>>
	namespaces?: Answer<ServiceNamespaces>
	slos?: Answer<ReadonlyArray<SloListRow>>
	chains?: Answer<ReadonlyArray<V2EscalationChain>>
	schedules?: Answer<ReadonlyArray<V2OnCallSchedule>>
	members?: ReadonlyArray<OrgMember> | undefined
	silences?: Answer<ReadonlyArray<V2AlertSilence>>
	windows?: Answer<ReadonlyArray<V2AlertMaintenanceWindow>>
	/** The org is in the `alertFlows` rollout, and what its flows read answered. */
	hasAlertFlows?: boolean | undefined
	flows?: Answer<ReadonlyArray<V2AlertFlow>>
	/** The Rules search box. */
	rulesQuery?: string | undefined
	uptimeQuery?: string | undefined
	uptimeStatus?: "all" | "down" | "degraded" | "paused" | undefined
	open?: HubOpen | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const ANALYST = Policy.grantsOf(["org:analyst"])

const ok = <A>(value: A) => ({ ok: value })
const failed = { failed: "The API is down" }
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const RULES = [
	ruleRow(1, {
		name: "Checkout error rate",
		signal_type: "error_rate",
		threshold: 0.05,
		tags_json: ["team:checkout"],
	}),
	ruleRow(2, { name: "Payment p95 latency" }),
	ruleRow(3, {
		name: "Search apdex",
		signal_type: "apdex",
		comparator: "lt",
		threshold: 0.9,
		apdex_threshold_ms: 500,
	}),
	ruleRow(4, {
		name: "Batch export throughput",
		enabled: false,
		signal_type: "throughput",
		threshold: 5000,
	}),
]
const STATES = [
	stateRow(1, { last_value: 0.01 }),
	stateRow(2, { last_status: "breached", last_value: 1840 }),
	stateRow(3, { last_status: "skipped", last_value: null, last_sample_count: 0, consecutive_healthy: 0 }),
]
const INCIDENTS = [
	incidentRow({ rule_name: "Payment p95 latency" }),
	incidentRow({
		id: "0199a003-0000-7000-8000-000000000009",
		rule_id: ruleRow(1).id,
		rule_name: "Checkout error rate",
		signal_type: "error_rate",
		last_observed_value: 0.08,
		threshold: 0.05,
		acknowledged_at: minutesAgo(5),
		acknowledged_by_name: "Ada Lovelace",
	}),
]

/** The synced alert rows answered and the overview's reads in. */
export const LOADED: HubAnswers = {
	rules: RULES,
	states: STATES,
	incidents: INCIDENTS,
	destinations: [destinationRow()],
	grants: ENGINEER,
	deliveries: ok([]),
	routingDeliveries: ok([]),
	schedules: ok([]),
	members: oncallMembers,
}

const FIRST_RUN: HubAnswers = { ...LOADED, rules: [], states: [], incidents: [] }

const ANOMALIES: HubAnswers = {
	...LOADED,
	rules: [ruleRow(2, { name: "Payment p95 latency" }), defaultAnomalyRuleRow(), scopedAnomalyRuleRow()],
	incidents: [
		anomalyIncidentRow({
			n: 1,
			ruleN: 8,
			severity: "critical",
			service: "checkout",
			environment: "production",
		}),
		anomalyIncidentRow({
			n: 2,
			ruleN: 7,
			severity: "warning",
			service: "search",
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
}

const MONITORS = [httpMonitor(), downMonitor(), pausedMonitor()]
const UPTIME: HubAnswers = {
	...LOADED,
	at: { tab: "uptime" },
	monitors: ok(MONITORS),
	namespaces: ok({}),
}

const SLOS: HubAnswers = {
	...LOADED,
	at: { tab: "slos" },
	slos: ok([
		{ slo: checkoutSlo(), status: sloStatus("burning") },
		{ slo: searchSlo(), status: sloStatus("healthy", { sloId: searchSlo().id }) },
	]),
}

const SILENCES: HubAnswers = {
	...LOADED,
	at: { tab: "silences" },
	silences: ok([
		...silencesWithWindows,
		silenceOf(5, { reason: "Load test on staging", startMin: -45, endMin: -45 }),
	]),
	windows: ok(populatedWindows),
}

const MAINTENANCE: HubAnswers = { ...LOADED, at: { tab: "maintenance" }, windows: ok(populatedWindows) }

const ONCALL: HubAnswers = {
	...LOADED,
	at: { tab: "on-call" },
	schedules: ok(populatedSchedules(NOW)),
	chains: ok(populatedChains([RULES[0]?.id ?? "", RULES[1]?.id ?? ""])),
}

const ROUTING: HubAnswers = {
	...LOADED,
	at: { tab: "routing" },
	destinations: chainDestinations,
	chains: ok(populatedChains([RULES[0]?.id ?? "", RULES[1]?.id ?? ""])),
}

/** Every state the baselines hold, by file name. */
export const HUB_STATES: ReadonlyArray<readonly [string, HubAnswers]> = [
	["inbox-loading", { grants: ENGINEER }],
	["inbox-sync-failed", { grants: ENGINEER, isSyncFailed: true }],
	["inbox", LOADED],
	["inbox-member", { ...LOADED, grants: MEMBER }],
	["inbox-analyst", { ...LOADED, grants: ANALYST, audience: "analyst" }],
	["inbox-first-run", FIRST_RUN],
	["inbox-strip", { ...LOADED, schedules: ok(populatedSchedules(NOW)) }],
	["inbox-anomalies", { ...ANOMALIES, at: { signal: "anomaly" } }],
	["inbox-anomalies-resolved", { ...ANOMALIES, at: { signal: "anomaly", anomalyStatus: "resolved" } }],
	["inbox-anomalies-service", { ...ANOMALIES, at: { signal: "anomaly", serviceName: "checkout" } }],
	["rules", { ...LOADED, at: { tab: "rules" } }],
	["rules-first-run", { ...FIRST_RUN, at: { tab: "rules" } }],
	["rules-firing", { ...LOADED, at: { tab: "rules", status: "firing" } }],
	["rules-search", { ...LOADED, at: { tab: "rules" }, rulesQuery: "checkout" }],
	["rules-anomaly", { ...ANOMALIES, at: { tab: "rules" } }],
	["uptime-loading", { ...LOADED, at: { tab: "uptime" } }],
	["uptime-failed", { ...LOADED, at: { tab: "uptime" }, monitors: failed, namespaces: ok({}) }],
	["uptime-empty", { ...UPTIME, monitors: ok([]) }],
	["uptime", UPTIME],
	["uptime-down", { ...UPTIME, uptimeStatus: "down" }],
	["uptime-search-empty", { ...UPTIME, uptimeQuery: "nothing matches" }],
	["slos-loading", { ...LOADED, at: { tab: "slos" } }],
	["slos-failed", { ...LOADED, at: { tab: "slos" }, slos: failed }],
	["slos-empty", { ...SLOS, slos: ok([]) }],
	["slos", SLOS],
	["silences-loading", { ...LOADED, at: { tab: "silences" } }],
	["silences-failed", { ...SILENCES, silences: failed }],
	["silences-empty", { ...SILENCES, silences: ok([]) }],
	["silences", SILENCES],
	["silences-window", { ...SILENCES, at: { tab: "silences", window: windowPublicId(weeklyWindow.id) } }],
	["silences-member", { ...SILENCES, grants: MEMBER }],
	["maintenance-loading", { ...LOADED, at: { tab: "maintenance" } }],
	["maintenance-failed", { ...MAINTENANCE, windows: failed }],
	["maintenance-empty", { ...MAINTENANCE, windows: ok([]) }],
	["maintenance", MAINTENANCE],
	["on-call-loading", { ...ONCALL, schedules: undefined }],
	["on-call-failed", { ...ONCALL, schedules: failed }],
	["on-call-empty", { ...ONCALL, schedules: ok([]) }],
	["on-call", ONCALL],
	["routing-loading", { ...ROUTING, routingDeliveries: undefined, chains: undefined }],
	["routing-failed", { ...ROUTING, routingDeliveries: failed, chains: failed }],
	["routing-empty", { ...ROUTING, destinations: [], chains: ok([]) }],
	["routing", ROUTING],
	["routing-member", { ...ROUTING, grants: MEMBER }],
	["dialog-new-destination", { ...ROUTING, open: "new-destination" }],
	["dialog-delete-destination", { ...ROUTING, open: "delete-destination" }],
	["dialog-delete-monitor", { ...UPTIME, open: "delete-monitor" }],
	["dialog-delete-chain", { ...ROUTING, open: "delete-chain" }],
	["dialog-delete-chain-in-use", { ...ROUTING, open: "delete-chain-in-use" }],
	["dialog-delete-schedule", { ...ONCALL, open: "delete-schedule" }],
	["dialog-delete-window", { ...MAINTENANCE, open: "delete-window" }],
	["dialog-new-window", { ...MAINTENANCE, open: "new-window" }],
	["dialog-edit-window", { ...MAINTENANCE, open: "edit-window" }],
	["dialog-silence", { ...SILENCES, open: "silence" }],
]

/** The answers of one named state; a lab entry picks its items from them. */
export const stateOf = (name: string): HubAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(HUB_STATES, ([state]) => state === name),
			([, answers]) => answers,
		),
		() => LOADED,
	)
