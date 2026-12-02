// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { findingsPageSpec } from "../../native/pages/security/findings"
import {
	FINDINGS_STATES,
	findingsFixtureProps,
	findingsIslandFixturePage,
} from "../../native/pages/security/findings/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-findings?item=<state>`: All findings (Effect UI) in the real shell, over the answers
// its parity baselines are drawn from. The fixtures' clock is pinned to their own time.

const ITEMS = [
	"populated",
	"partial",
	"empty",
	"filtered-empty",
	"disabled",
	"forbidden",
	"error",
	"loading",
] as const

export const lab = nativeShellLab("Security findings", {
	path: "/lab/security-findings",
	items: ITEMS,
	route: (item) =>
		AppRoute.SecurityFindings({
			search: stateNamed(FINDINGS_STATES, item, { search: {}, list: null, seed: {} }).search,
		}),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(FINDINGS_STATES, item, { search: {}, list: null, seed: {} })
		return defineNativePage("SecurityFindings", findingsIslandFixturePage(fixture), {
			...findingsPageSpec,
			props: (_route, envelope) => findingsFixtureProps(securityLabEnvelope(envelope), fixture),
		})
	},
})
