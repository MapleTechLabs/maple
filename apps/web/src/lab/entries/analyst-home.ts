// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { overviewPageSpec } from "../../native/pages/overview"
import { ORG } from "../../page/kit/alert-test-rows"
import { STATES } from "../../native/pages/overview/analyst-fixture-data"
import { analystIslandFixturePage } from "../../native/pages/overview/analyst-fixtures"
import { LOADED, overviewIslandFixturePage } from "../../native/pages/overview/fixtures"
import { makeOverviewPage } from "../../native/pages/overview/OverviewPage"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { ANALYST_CLERK } from "../shell-frame"

// `/lab/analyst-home?item=<state>`: the Overview an analyst gets (Effect UI), inside the analyst's
// shell, with nothing wrong, with incidents and failing checks, with nothing set up, loading and
// with one read failing.

export const lab = nativeShellLab("Analyst overview", {
	path: "/lab/analyst-home",
	items: STATES,
	route: AppRoute.Home({ search: {} }),
	orgId: ORG,
	clerk: ANALYST_CLERK,
	page: (item) =>
		defineNativePage(
			"Overview",
			makeOverviewPage({
				operator: overviewIslandFixturePage(LOADED),
				analyst: analystIslandFixturePage(item),
			}),
			overviewPageSpec,
		),
})
