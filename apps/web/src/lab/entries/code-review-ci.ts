// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { ciPageSpec } from "../../native/pages/code-review/ci"
import { ciIslandFixturePage } from "../../native/pages/code-review/ci/fixtures"
import { CI_STATES, type CiAnswers } from "../../native/pages/code-review/ci/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-ci?item=<state>`: the Code Review CI tab (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"filtered",
	"more-loaded",
	"more-error",
	"runs-empty-filtered",
	"runs-error",
	"no-ci",
	"empty",
	"empty-filtered",
	"loading",
	"error",
] as const

const answersOf = (item: (typeof ITEMS)[number]): CiAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(CI_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): CiAnswers => ({}),
	)

export const lab = nativeShellLab("Code Review CI", {
	path: "/lab/code-review-ci",
	items: ITEMS,
	route: AppRoute.CodeReviewCi({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewCi", ciIslandFixturePage(answers), {
			...ciPageSpec,
			props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
		})
	},
})
