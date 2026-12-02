// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { statusPageNewSpec } from "../../native/pages/status-pages/builder"
import {
	builderIslandFixturePage,
	builderSeedOf,
	monitorsOfCase,
	setupOf,
} from "../../native/pages/status-pages/builder/fixtures"
import { BUILDER_STATES, type BuilderCase } from "../../native/pages/status-pages/builder-states"
import { ENGINEER } from "../../native/pages/status-pages/list-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/status-page-new?item=<state>`: the new status page builder (Effect UI) inside the real shell,
// one state at a time, over the fixtures its parity test holds to the Foldkit baselines.

const ITEMS = [
	"choose",
	"choose-member",
	"agent",
	"loading",
	"failed",
	"seeded",
	"many",
	"no-monitors",
	"member",
	"named",
	"bad-slug",
	"bad-domain",
	"row-open",
	"add-sheet",
	"publishing",
	"slug-taken",
] as const
type Item = (typeof ITEMS)[number]

const caseOf = (item: Item): BuilderCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(BUILDER_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): BuilderCase => ({}),
	)

const labPage = (item: Item) => {
	const c = caseOf(item)
	return defineNativePage(
		"StatusPageNew",
		builderIslandFixturePage(monitorsOfCase(c), c.grants ?? ENGINEER, builderSeedOf(c)),
		{
			...statusPageNewSpec,
			props: (_route, envelope) => ({
				setup: setupOf(c),
				...envelope,
				context: { ...envelope.context, requiresSession: true },
			}),
		},
	)
}

export const lab = nativeShellLab("New status page", {
	path: "/lab/status-page-new",
	items: ITEMS,
	route: AppRoute.StatusPageNew({ search: {} }),
	orgId: "org_lab_status_page_new",
	page: (item) => labPage(item),
})
