// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { sloPageSpec } from "../../native/pages/alerts/slo"
import { rawSloIdOf, sloIslandFixturePage } from "../../native/pages/alerts/slo/fixtures"
import { type SloAnswers, SLO_STATES } from "../../native/pages/alerts/slo/states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/slo?item=<state>&data=worst`: the SLO page (Effect UI) inside the real shell, over the same
// answers its parity baselines are drawn from, with its charts drawn.

const ITEMS = [
	"healthy",
	"loading",
	"burning",
	"slow",
	"low-target",
	"holding",
	"sparse",
	"no-data",
	"exhausted",
	"budget-spent",
	"burning-spent",
	"status-error",
	"history-error",
	"incidents-unavailable",
	"alerting-off",
	"member",
	"delete",
	"not-found",
] as const

const WORST_NAME = "Checkout API availability for the EU payments cluster, weekdays and long weekends"

const answersOf = (item: (typeof ITEMS)[number], data: LabData): SloAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(SLO_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): SloAnswers => ({}),
	)
	// The lab draws the charts: their runtime and the theme are real here.
	const drawn: SloAnswers = { ...found, charts: "ready" }
	return data === "worst" && drawn.slo !== undefined && "ok" in drawn.slo
		? { ...drawn, slo: { ok: { ...drawn.slo.ok, name: WORST_NAME } } }
		: drawn
}

export const lab = nativeShellLab("SLO page", {
	path: "/lab/slo",
	items: ITEMS,
	route: AppRoute.AlertsSlo({ sloId: rawSloIdOf({}), search: {} }),
	orgId: "org_lab_slo",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("AlertsSlo", sloIslandFixturePage(answers), {
			...sloPageSpec,
			props: (_route, envelope) => ({
				sloId: rawSloIdOf(answers),
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
