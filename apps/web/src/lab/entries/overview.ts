import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { overviewPageSpec } from "../../pages/overview"
import { analystIslandFixturePage } from "../../pages/overview/analyst-fixtures"
import {
	LOADED,
	OPERATOR_STATES,
	overviewFixtureProps,
	overviewIslandFixturePage,
} from "../../pages/overview/fixtures"
import { makeOverviewPage } from "../../pages/overview/OverviewPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/overview?item=<state>`: the engineers' Overview (Effect UI) inside the real shell, one state
// at a time over fixture answers; the setup states run in Clerk mode.

const ITEMS = [
	"personalized",
	"personalized-ranking",
	"customized",
	"not-set-up",
	"loaded",
	"all-clear",
	"many-firing",
	"alerts-unavailable",
	"sampled",
	"setup-waiting",
	"setup-celebration",
	"facets-failed",
	"all-failed",
	"cards-failed",
	"quiet",
	"never-sent",
	"empty-never",
	"loading",
	"arriving",
	"arriving-all",
	"arriving-clear",
	"arriving-quiet",
	"arriving-telemetry",
	"arriving-again",
	"arriving-sparse",
	"arriving-failed",
	"arriving-setup",
	"arriving-connected",
] as const

const stateOf = (item: (typeof ITEMS)[number]) =>
	Option.getOrElse(
		Arr.findFirst(OPERATOR_STATES, ([name]) => name === item),
		() => ["loaded", {}, LOADED] as const,
	)

export const lab = nativeShellLab("Overview", {
	path: "/lab/overview",
	items: ITEMS,
	route: AppRoute.Home({ search: {} }),
	orgId: "org_lab_overview",
	page: (item) => {
		const [, search, answers] = stateOf(item)
		return defineNativePage(
			"Overview",
			makeOverviewPage({
				operator: overviewIslandFixturePage(answers),
				analyst: analystIslandFixturePage("loading"),
			}),
			{
				...overviewPageSpec,
				props: (_route, envelope) => ({
					search,
					...envelope,
					context: answers.home
						? overviewFixtureProps(envelope.context.orgId, search, answers).context
						: {
								...envelope.context,
								requiresSession: answers.setup !== undefined && answers.setup !== null,
							},
				}),
			},
		)
	},
})
