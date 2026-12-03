// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { detectionFormPageSpec } from "../../native/pages/security/detection-form"
import {
	DETECTION_FORM_STATES,
	detectionFormFixtureProps,
	detectionFormIslandFixturePage,
} from "../../native/pages/security/detection-form/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-detection-form?item=<state>`: the detection editor (Effect UI) in the real shell,
// over the answers its parity baselines are drawn from.

const ITEMS = ["detection-new", "detection-new-template", "detection-edit", "detection-error"] as const

const FALLBACK = { grants: "admin", search: {}, existing: null, destinations: null } as const

export const lab = nativeShellLab("Security detection editor", {
	path: "/lab/security-detection-form",
	items: ITEMS,
	route: AppRoute.SecurityDetectionNew({ search: {} }),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(DETECTION_FORM_STATES, item, FALLBACK)
		return defineNativePage("SecurityDetectionNew", detectionFormIslandFixturePage(fixture), {
			...detectionFormPageSpec,
			props: (_route, envelope) => detectionFormFixtureProps(securityLabEnvelope(envelope), fixture),
		})
	},
})
