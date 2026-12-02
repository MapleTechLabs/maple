// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { integrationsHubPageSpec } from "../../native/pages/integrations"
import { hubIslandFixturePage } from "../../native/pages/integrations/hub-fixtures"
import { type HubAnswers, HUB_STATES } from "../../native/pages/integrations/hub-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/integrations-hub?item=<state>`: the integrations hub (Effect UI) inside the real shell, over
// the same answers its parity baselines are drawn from.

const ITEMS = [
	"connected",
	"empty",
	"member",
	"flag-off",
	"filter-query",
	"attention",
	"attention-all",
	"status-failed",
	"data-sources-failed",
	"partly-loaded",
	"loading",
] as const

const answersOf = (item: (typeof ITEMS)[number]): HubAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(HUB_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): HubAnswers => ({ statuses: {} }),
	)

export const lab = nativeShellLab("Integrations hub", {
	path: "/lab/integrations-hub",
	items: ITEMS,
	route: AppRoute.Integrations({ search: {} }),
	orgId: "org_lab_integrations",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("IntegrationsHub", hubIslandFixturePage(answers), {
			...integrationsHubPageSpec,
			props: (route, envelope) => ({
				search: route.search,
				...envelope,
				// The grants and the flag come from the session, as with Clerk.
				context: {
					...envelope.context,
					requiresSession: answers.grants !== undefined || answers.hasDataSources !== undefined,
				},
			}),
		})
	},
})
