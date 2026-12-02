// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { defineNativePage } from "../../native/island"
import { errorsHubPageSpec } from "../../native/pages/errors"
import { hubIslandFixturePage } from "../../native/pages/errors/hub-fixtures"
import { HUB_LAB_ITEMS, hubLabState } from "../../native/pages/errors/hub-lab"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { ANALYST_CLERK } from "../shell-frame"

// `/lab/errors-analyst?item=<state>`: the errors list as an analyst reads it, with no checkbox,
// picker or bulk bar, in the analyst's shell.

export const lab = nativeShellLab("Errors list (analyst)", {
	path: "/lab/errors-analyst",
	items: HUB_LAB_ITEMS,
	route: AppRoute.Errors({ search: {} }),
	orgId: "org_lab_errors",
	clerk: ANALYST_CLERK,
	page: (item, data) => {
		const state = hubLabState(item, data)
		return defineNativePage(
			"ErrorsHub",
			hubIslandFixturePage({ ...state.answers, grants: Policy.grantsOf(["org:analyst"]) }, state.seed),
			{ ...errorsHubPageSpec, props: (_route, envelope) => ({ search: state.search, ...envelope }) },
		)
	},
})
