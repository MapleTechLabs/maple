// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AnomalyIncidentNotFoundError } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { anomalyPageSpec } from "../../native/pages/anomalies"
import {
	ANOMALY_ID,
	ANOMALY_NOW,
	anomalyIncident,
	anomalyTimeseries,
	ERROR_SPIKE,
	errorIssue,
	LINK_ISSUES,
	LINKED_ISSUE,
	RESOLVED,
} from "../../native/pages/anomalies/fixture-wire"
import {
	type AnomalyAnswers,
	type AnomalySeed,
	anomalyIslandFixturePage,
} from "../../native/pages/anomalies/fixtures"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/anomaly?item=<state>&data=worst`: the anomaly page (Effect UI) inside the real shell, one
// state at a time, over fixtures. The clock is the fixtures' own, so relative times stay put.

const ITEMS = [
	"open",
	"linked",
	"error-spike",
	"resolved",
	"stale",
	"link-dialog",
	"resolve-dialog",
	"loading",
	"failed",
	"not-found",
] as const
type Item = (typeof ITEMS)[number]

/** A service and environment with no break point, as a vendor SDK can report them. */
const WORST = {
	service_name: "com-example-payments-checkout-orchestrator-legacy-upstream-dependency-gateway-v2",
	deployment_env: "production-eu-central-1-blue-green-canary-shadow",
	last_observed_value: 987_654_321,
}

const loaded = (data: LabData, overrides: Readonly<Record<string, unknown>> = {}): AnomalyAnswers => ({
	incident: Effect.succeed(anomalyIncident(data === "worst" ? { ...WORST, ...overrides } : overrides)),
	timeseries: Effect.succeed(anomalyTimeseries()),
})

const answersOf = (item: Item, data: LabData): AnomalyAnswers => {
	switch (item) {
		case "open":
		case "stale":
		case "resolve-dialog":
			return loaded(data)
		case "linked":
			return {
				...loaded(data, { error_issue_id: LINKED_ISSUE }),
				linkedIssue: Effect.succeed(
					errorIssue(LINKED_ISSUE, "CheckoutError", { message: "card declined", claimed: true }),
				),
			}
		case "error-spike":
			return loaded(data, ERROR_SPIKE)
		case "resolved":
			return loaded(data, RESOLVED)
		case "link-dialog":
			return { ...loaded(data), linkIssues: Effect.succeed(LINK_ISSUES) }
		case "loading":
			return { incident: null }
		case "failed":
			return { incident: Effect.fail(toLoadFailure(new Error("The API is down"))) }
		case "not-found":
			return {
				incident: Effect.fail(
					toLoadFailure(
						new AnomalyIncidentNotFoundError({
							message: "Anomaly incident not found",
							incidentId: ANOMALY_ID,
						}),
					),
				),
			}
	}
}

const seedOf = (item: Item): AnomalySeed => {
	switch (item) {
		case "stale":
			return { nowMs: ANOMALY_NOW + 30 * 86_400_000 }
		case "link-dialog":
			return { nowMs: ANOMALY_NOW, linkOpen: true, linkOpening: 1 }
		case "resolve-dialog":
			return { nowMs: ANOMALY_NOW, resolveOpen: true }
		default:
			return { nowMs: ANOMALY_NOW }
	}
}

export const lab = nativeShellLab("Anomaly", {
	path: "/lab/anomaly",
	items: ITEMS,
	route: AppRoute.Anomaly({ incidentId: ANOMALY_ID }),
	orgId: "org_lab_anomaly",
	page: (item, data) =>
		defineNativePage(
			"Anomaly",
			anomalyIslandFixturePage(answersOf(item, data), seedOf(item)),
			anomalyPageSpec,
		),
})
