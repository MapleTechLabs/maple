// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { tabsPageSpec } from "../../native/pages/security/tabs"
import {
	TABS_STATES,
	tabsFixtureProps,
	tabsIslandFixturePage,
} from "../../native/pages/security/tabs/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-code?item=<state>`: the code audit's Overview, Findings and Runs tabs (Effect UI) in
// the real shell, over the answers their parity baselines are drawn from.

const ITEMS = [
	"overview",
	"empty",
	"not-enabled",
	"add-target",
	"add-target-invalid",
	"add-target-exists",
	"spend-and-models",
	"findings",
	"findings-fixed",
	"findings-member",
	"runs",
] as const

export const lab = nativeShellLab("Security code audit", {
	path: "/lab/security-code",
	items: ITEMS,
	route: AppRoute.SecurityCode(),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(TABS_STATES, item, { tab: "overview", answers: "loaded" })
		return defineNativePage("Security", tabsIslandFixturePage(fixture), {
			...tabsPageSpec,
			props: (_route, envelope) => tabsFixtureProps(fixture, securityLabEnvelope(envelope)),
		})
	},
})
