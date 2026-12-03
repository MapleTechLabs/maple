// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { detectionsPageSpec } from "../../native/pages/security/detections"
import {
	DETECTIONS_STATES,
	detectionsIslandFixturePage,
} from "../../native/pages/security/detections/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-detections?item=<state>`: the Detections page (Effect UI) in the real shell, over the
// answers its parity baselines are drawn from. The hosted product: the session's grants decide.

const ITEMS = ["detections", "detections-empty", "detections-member", "detections-error"] as const

export const lab = nativeShellLab("Security detections", {
	path: "/lab/security-detections",
	items: ITEMS,
	route: AppRoute.SecurityDetections(),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage(
			"SecurityDetections",
			detectionsIslandFixturePage(stateNamed(DETECTIONS_STATES, item, { grants: "admin", list: null })),
			{ ...detectionsPageSpec, props: (_route, envelope) => securityLabEnvelope(envelope) },
		),
})
