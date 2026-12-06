// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { deploymentsPageSpec } from "../../native/pages/deployments"
import { DEPLOYMENTS_STATES, deploymentsIslandFixturePage } from "../../native/pages/deployments/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { stateNamed } from "../security-lab/native"

// `/lab/deployments?item=<state>`: the Deployments page (Effect UI) in the real shell, over a
// synthetic shop stack recorded through the same sanitizer the CLI runs.

const ITEMS = ["changed", "failed", "first", "release-only", "empty", "no-access", "error"] as const

export const lab = nativeShellLab("Deployments", {
	path: "/lab/deployments",
	items: ITEMS,
	route: AppRoute.Deployments({ search: {} }),
	orgId: "org_lab",
	page: (item) => {
		const state = stateNamed(DEPLOYMENTS_STATES, item, { grants: "admin", list: null })
		return defineNativePage("Deployments", deploymentsIslandFixturePage(state), {
			...deploymentsPageSpec,
			props: (route, envelope) => ({
				...envelope,
				context: { ...envelope.context, requiresSession: true },
				// The state's deploy opens first; picking another one in the list follows the route.
				search: { id: route.search.id ?? state.id },
			}),
		})
	},
})
