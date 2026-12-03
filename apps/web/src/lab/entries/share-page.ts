// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { SHARE_STATES, SHARE_TOKEN, type ShareCase } from "../../native/pages/dashboards/share-states"
import { sharePageSpec } from "../../native/pages/share"
import { shareIslandFixturePage } from "../../native/pages/share/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/share-page?item=<state>`: the public share page (Effect UI), one state at a time, over the
// fixtures its parity test holds to the Foldkit baselines. The app draws it bare, outside the shell;
// the lab hosts it in the shell frame like every native page lab.

const ITEMS = [
	"board",
	...Arr.filter(
		Arr.map(SHARE_STATES, ([name]) => name),
		(name) => name !== "board",
	),
] as const

const caseOf = (item: string): ShareCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(SHARE_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): ShareCase => ({}),
	)

const labPage = (item: string) => {
	const c = caseOf(item)
	return defineNativePage("Share", shareIslandFixturePage(c), {
		...sharePageSpec,
		props: (_route, envelope) => ({ ...envelope, token: SHARE_TOKEN, search: c.search ?? {} }),
	})
}

export const lab = nativeShellLab("Share page", {
	path: "/lab/share-page",
	items: ITEMS,
	route: AppRoute.Share({ token: SHARE_TOKEN, search: {} }),
	orgId: "org_lab_share",
	page: (item) => labPage(item),
})
