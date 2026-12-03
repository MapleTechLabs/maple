// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Schema } from "effect"
import { defineNativePage } from "../../native/island"
import { runPageSpec } from "../../native/pages/security/run"
import { RUN_STATES, runFixtureProps, runIslandFixturePage } from "../../native/pages/security/run/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { RUN_IDS } from "../security-fixture"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-run?item=<state>`: one code audit run (Effect UI) in the real shell, over the answers
// its parity baselines are drawn from.

const ITEMS = [
	"run-live",
	"run-incomplete",
	"run-failed",
	"run-cancelled",
	"run-deep-incomplete",
	"run-deep-live",
] as const

export const lab = nativeShellLab("Security run", {
	path: "/lab/security-run",
	items: ITEMS,
	route: AppRoute.SecurityRun({ runId: Schema.decodeSync(SecurityAuditRunId)(RUN_IDS.dashboard) }),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(RUN_STATES, item, { runId: RUN_IDS.dashboard })
		return defineNativePage("SecurityRun", runIslandFixturePage(fixture), {
			...runPageSpec,
			props: (_route, envelope) => runFixtureProps(fixture, securityLabEnvelope(envelope)),
		})
	},
})
