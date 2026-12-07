// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { INCIDENT_ID } from "../../native/model/kit/alert-test-rows"
import { defineNativePage } from "../../native/island"
import { incidentPageSpec } from "../../native/pages/alerts/incident"
import { incidentIslandFixturePage } from "../../native/pages/alerts/incident/fixtures"
import { INCIDENT_STATES, type IncidentAnswers } from "../../native/pages/alerts/incident/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/incident?item=<state>`: the alert incident page (Effect UI) inside the real shell, over
// fixtures. Every state its parity test draws: `loaded` is an open p95 incident, `analyst` a role
// that may not respond, `resolve-dialog` and `silence-dialog` the questions its actions ask,
// `escalation` and `paged` its chain at work, `anomaly` an anomaly rule's evidence.

const ITEMS = [
	"loaded",
	"acknowledged",
	"resolve-dialog",
	"resolved",
	"held",
	"analyst",
	"silence-dialog",
	"silenced",
	"investigation",
	"escalation",
	"paged",
	"anomaly",
	"uptime-linked",
	"slo-budget",
	"audit-admin",
	"cost-budget",
	"rule-deleted",
	"loading",
	"not-found",
] as const

const answersOf = (item: (typeof ITEMS)[number]): IncidentAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(INCIDENT_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): IncidentAnswers => ({}),
	)

export const lab = nativeShellLab("Incident", {
	path: "/lab/incident",
	items: ITEMS,
	route: AppRoute.AlertIncident({ incidentId: INCIDENT_ID, search: {} }),
	orgId: "org_lab_incident",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("AlertIncident", incidentIslandFixturePage(answers), {
			...incidentPageSpec,
			props: (route, envelope) => ({
				incidentId: answers.incidentId ?? route.incidentId,
				...envelope,
				// The viewer reads their grants from the session, as with Clerk.
				context: {
					...envelope.context,
					requiresSession: true,
					aiCardGate: answers.aiCardGate ?? null,
				},
			}),
		})
	},
})
