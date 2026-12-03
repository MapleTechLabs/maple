// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { cloudPageSpec } from "../../native/pages/security/cloud"
import {
	CLOUD_STATES,
	cloudFixtureProps,
	cloudIslandFixturePage,
} from "../../native/pages/security/cloud/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-cloud?item=<state>`: the Cloud page (Effect UI) in the real shell, over the answers
// its parity baselines are drawn from: AWS, Google Cloud and both, each setup state, and a finding.

const ITEMS = [
	"cloud",
	"cloud-no-connection",
	"cloud-not-requested",
	"cloud-awaiting-grant",
	"cloud-all-clear",
	"cloud-failing",
	"cloud-error",
	"cloud-detail",
	"cloud-mixed",
	"cloud-gcp-only",
	"cloud-gcp-not-requested",
	"cloud-gcp-requested",
	"cloud-gcp-requested-with-aws",
	"cloud-gcp-not-activated",
	"cloud-gcp-denied",
	"cloud-gcp-detail",
] as const

const FALLBACK = {
	screen: "list",
	search: {},
	findingSearch: {},
	overview: null,
	findings: null,
	detail: null,
} as const

export const lab = nativeShellLab("Security cloud", {
	path: "/lab/security-cloud",
	items: ITEMS,
	route: AppRoute.SecurityCloud({ search: {} }),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(CLOUD_STATES, item, FALLBACK)
		return defineNativePage("SecurityCloud", cloudIslandFixturePage(fixture), {
			...cloudPageSpec,
			props: (_route, envelope) => cloudFixtureProps(securityLabEnvelope(envelope), fixture),
		})
	},
})
