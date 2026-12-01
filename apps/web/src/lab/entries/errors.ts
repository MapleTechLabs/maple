// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { errorsHubPageSpec } from "../../native/pages/errors"
import { hubIslandFixturePage } from "../../native/pages/errors/hub-fixtures"
import { HUB_LAB_ITEMS, hubLabState } from "../../native/pages/errors/hub-lab"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/errors?item=<state>&data=worst`: the errors list (Effect UI) inside the real shell, one
// state at a time, over fixtures, as a member.

export const lab = nativeShellLab("Errors list", {
	path: "/lab/errors",
	items: HUB_LAB_ITEMS,
	route: AppRoute.Errors({ search: {} }),
	orgId: "org_lab_errors",
	page: (item, data) => {
		const state = hubLabState(item, data)
		return defineNativePage("ErrorsHub", hubIslandFixturePage(state.answers, state.seed), {
			...errorsHubPageSpec,
			props: (_route, envelope) => ({ search: state.search, ...envelope }),
		})
	},
})
