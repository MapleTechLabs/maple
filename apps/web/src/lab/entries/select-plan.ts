// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { selectPlanFixturePage } from "../../native/pages/onboarding/select-plan/fixtures"
import { labMount, nativeLab } from "../native-lab"

// `/lab/select-plan`: the plan page over a catalog holding both brands' plans, so a Maple build
// shows Startup and Enterprise and a Safesight build (`VITE_BRAND=safesight`) only Safesight Team.
// Clicking a plan does nothing: there is no checkout here.

export const lab = nativeLab("Select plan", () =>
	labMount("select-plan", selectPlanFixturePage("both-brands", false), {
		orgId: "org_lab",
		isReactivating: false,
		isCheckoutReturn: false,
		isPlanActive: false,
	}),
)
