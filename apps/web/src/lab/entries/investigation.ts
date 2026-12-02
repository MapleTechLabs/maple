// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { investigationPageSpec } from "../../native/pages/investigations/detail"
import {
	type InvestigationAnswers,
	investigationIslandFixturePage,
} from "../../native/pages/investigations/detail/fixtures"
import { caseOf, investigationStates } from "../../native/pages/investigations/detail/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/investigation?item=<state>`: the investigation page (Effect UI) inside the real shell, over
// fixtures, with one connected repository. Every state its parity test draws: `case-*` each verdict
// case, `evidence`, `chat` and `transcript` its tabs, `action-open` a proposed action's sheet (and the
// handoff inside it), `card-gate` the no-card trial, `resolving` and `restarting` a write in flight.

const STATES = investigationStates()

/** The diagnosed case first: the default. */
const ITEMS: readonly [string, ...ReadonlyArray<string>] = [
	"case-diagnosed",
	...Arr.filter(
		Arr.map(STATES, ([name]) => name),
		(name) => name !== "case-diagnosed",
	),
]

const answersOf = (item: string): InvestigationAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): InvestigationAnswers => ({}),
	)

const diagnosed = caseOf("diagnosed")

export const lab = nativeShellLab("Investigation", {
	path: "/lab/investigation",
	items: ITEMS,
	route: AppRoute.Investigation({ id: diagnosed.id, search: {} }),
	orgId: "org_lab_investigation",
	page: (item) => {
		const answers: InvestigationAnswers = { repo: "acme/checkout", ...answersOf(item) }
		return defineNativePage("Investigation", investigationIslandFixturePage(answers, Date.now()), {
			...investigationPageSpec,
			props: (route, envelope) => ({
				id: answers.id ?? route.id,
				search: answers.search ?? route.search,
				...envelope,
				context: { ...envelope.context, aiCardGate: answers.aiCardGate ?? null },
			}),
		})
	},
})
