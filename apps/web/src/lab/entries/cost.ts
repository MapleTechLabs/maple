// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { LAB_SOURCES } from "../cost-fixture"
import { defineNativePage } from "../../island"
import { costPageSpec } from "../../pages/cost/main"
import { costIslandFixturePage, costSeed, requiresSessionOf, searchFor } from "../../pages/cost/main/fixtures"
import { nativeStateOf } from "../../pages/cost/main/native-states"
import { COST_STATES, type CostState } from "../../pages/cost/main/states"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cost?item=<state>&data=worst`: the Cost page (Effect UI) inside the real shell over synthetic
// cost, in each state its parity baselines are drawn from. A dialog step opens fresh: what a state
// typed or was refused inside a step is held by that step's scene test.

const NAMES = Arr.map(COST_STATES, ([name]) => name)
const ITEMS: readonly [string, ...ReadonlyArray<string>] = [
	"populated",
	...Arr.filter(NAMES, (name) => name !== "populated"),
]

const WORST_ACCOUNT = "Production data platform account shared by every team in eu-central-1 and us-east-1"

const stateOf = (item: string): CostState =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(COST_STATES, ([name]) => name === item),
			([, state]) => state,
		),
		(): CostState => ({ start: "populated" }),
	)

/** The worst case: every source named by an account far longer than a row holds. */
const worstOf = (data: LabData) =>
	data === "worst"
		? {
				ok: {
					sources: Arr.map(LAB_SOURCES.synced.sources, (source) => ({
						...source,
						accountName: WORST_ACCOUNT,
					})),
				},
			}
		: undefined

export const lab = nativeShellLab("Cloud cost", {
	path: "/lab/cost",
	items: ITEMS,
	route: AppRoute.Cost({ search: {} }),
	orgId: "org_lab_gcp",
	page: (item, data) => {
		const state = nativeStateOf(stateOf(item))
		const worst = worstOf(data)
		const answers = worst === undefined ? state.answers : { ...state.answers, sources: worst }
		return defineNativePage("Cost", costIslandFixturePage(answers, costSeed(state.seed)), {
			...costPageSpec,
			props: (_route, envelope) => ({
				...envelope,
				search: searchFor(answers.start),
				// The member states read their grants from a session, as with Clerk.
				context: {
					...envelope.context,
					canReadDeployments: item === "link-service",
					requiresSession: requiresSessionOf(answers),
				},
			}),
		})
	},
})
