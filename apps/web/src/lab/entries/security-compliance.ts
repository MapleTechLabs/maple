// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { compliancePageSpec } from "../../native/pages/security/compliance"
import {
	COMPLIANCE_STATES,
	complianceIslandFixturePage,
} from "../../native/pages/security/compliance/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-compliance?item=<state>`: Compliance (Effect UI) in the real shell, over the answers its
// parity baselines are drawn from.

const ITEMS = [
	"populated",
	"partial",
	"cis-earlier-versions",
	"nothing-connected",
	"disabled",
	"forbidden",
	"error",
	"loading",
] as const

export const lab = nativeShellLab("Security compliance", {
	path: "/lab/security-compliance",
	items: ITEMS,
	route: AppRoute.SecurityCompliance({ search: {} }),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage(
			"SecurityCompliance",
			complianceIslandFixturePage(
				stateNamed(COMPLIANCE_STATES, item, { summary: null, controls: null }),
			),
			{
				...compliancePageSpec,
				props: (route, envelope) => ({ search: route.search, ...securityLabEnvelope(envelope) }),
			},
		),
})
