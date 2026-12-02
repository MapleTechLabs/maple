/** The SLO page's states, as answers and edits both page versions are drawn from. */
import { SloPublicId, type V2Slo, type V2SloHistory, type V2SloStatus } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { sloRuleName } from "@maple/domain/slo"
import { SLO_NOT_FOUND_CODE } from "../../../../page/alerts/shared/slo-commands"
import {
	budgetIncidentRow,
	burnIncidentRow,
	checkoutSlo,
	lowTargetSlo,
	type SloScenario,
	sloHistory,
	sloStatus,
	sloUuid,
} from "../../../../page/alerts/shared/slo-test-fixtures"
import { destinationRow } from "../../../../page/kit/alert-test-rows"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

export type SloEdit = "toggle" | "delete" | "confirm-delete"

export type SloAnswers = Readonly<{
	/** The URL's raw id; absent is the answered SLO's (or the checkout SLO's). */
	rawSloId?: string | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	slo?: Answer<V2Slo> | undefined
	status?: Answer<V2SloStatus> | undefined
	history?: Answer<V2SloHistory> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	/** `failed`: the incidents stream stopped before its first answer. */
	incidents?: ReadonlyArray<AlertIncidentRow> | "failed" | undefined
	/** The chart runtime and theme colours: `ready`, `failed`, or still loading. */
	charts?: "ready" | "failed" | undefined
	edits?: ReadonlyArray<SloEdit> | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The warehouse query timed out."))
export const goneFailure: LoadFailure = { ...failure, code: SLO_NOT_FOUND_CODE, message: "SLO not found." }

export const publicSloId = (slo: V2Slo): string => Schema.encodeSync(SloPublicId)(slo.id)

export const INCIDENT = burnIncidentRow()
const RESOLVED = burnIncidentRow({
	id: "0199a003-0000-7000-8000-000000000004",
	status: "resolved",
	severity: "warning",
	resolved_at: INCIDENT.last_triggered_at,
})
export const CHECKOUT = checkoutSlo()
export const LOW_TARGET = lowTargetSlo()
/** Its environment is a typo for `production`, so it counts nothing. */
export const SIGNUP = checkoutSlo({
	id: sloUuid(5),
	name: "Signup flow",
	alert_rule_id: "0199a002-0000-7000-8000-00000000000b",
	service_name: "signup",
	environments: ["prod"],
})
const OFF = checkoutSlo({ alerting: { ...CHECKOUT.alerting, enabled: false } })

/** The SLO with everything read under `scenario`, and `incidents` synced. */
export const loadedSlo = (
	slo: V2Slo,
	scenario: SloScenario,
	incidents: ReadonlyArray<AlertIncidentRow>,
	fields: SloAnswers = {},
): SloAnswers => {
	const figures = { sloId: slo.id, targetPercent: slo.target_percent }
	return {
		grants: ENGINEER,
		slo: { ok: slo },
		status: { ok: sloStatus(scenario, figures) },
		history: { ok: sloHistory(scenario, { ...figures, days: slo.window_days }) },
		destinations: [destinationRow()],
		incidents,
		...fields,
	}
}

const healthy = (fields: SloAnswers = {}) => loadedSlo(CHECKOUT, "healthy", [RESOLVED], fields)

export const SLO_STATES: ReadonlyArray<readonly [string, SloAnswers]> = [
	["loading", { grants: ENGINEER }],
	["bad-id", { grants: ENGINEER, rawSloId: "not-an-slo" }],
	["not-found", { grants: ENGINEER, slo: { failed: goneFailure } }],
	["failed", { grants: ENGINEER, slo: { failed: failure } }],
	["slo-only", { grants: ENGINEER, slo: { ok: CHECKOUT } }],
	["healthy", healthy()],
	["charts", healthy({ charts: "ready" })],
	["charts-failed", healthy({ charts: "failed" })],
	["burning", loadedSlo(CHECKOUT, "burning", [INCIDENT])],
	["holding", loadedSlo(CHECKOUT, "holding", [INCIDENT])],
	[
		"slow",
		loadedSlo(CHECKOUT, "slow", [
			burnIncidentRow({ severity: "warning", threshold: 3, last_observed_value: 3.2 }),
		]),
	],
	[
		"low-target",
		loadedSlo(LOW_TARGET, "capped", [
			burnIncidentRow({
				id: "0199a003-0000-7000-8000-000000000003",
				rule_id: LOW_TARGET.alert_rule_id ?? "",
				rule_name: sloRuleName(LOW_TARGET.name),
				threshold: 8,
				last_observed_value: 8.3,
			}),
		]),
	],
	["sparse", loadedSlo(CHECKOUT, "sparse", [])],
	["no-data", loadedSlo(SIGNUP, "no-data", [])],
	["exhausted", loadedSlo(CHECKOUT, "exhausted", [RESOLVED])],
	["budget-spent", loadedSlo(CHECKOUT, "exhausted", [budgetIncidentRow(), RESOLVED])],
	["burning-spent", loadedSlo(CHECKOUT, "spent-burning", [INCIDENT, budgetIncidentRow()])],
	["status-error", healthy({ status: { failed: failure } })],
	["history-error", healthy({ history: { failed: failure } })],
	["incidents-loading", healthy({ incidents: undefined })],
	["incidents-unavailable", healthy({ incidents: "failed" })],
	["alerting-off", loadedSlo(OFF, "healthy", [])],
	["unknown-destination", healthy({ destinations: [] })],
	["member", healthy({ grants: MEMBER })],
	["toggling", healthy({ edits: ["toggle"] })],
	["delete", healthy({ edits: ["delete"] })],
	["deleting", healthy({ edits: ["delete", "confirm-delete"] })],
]
