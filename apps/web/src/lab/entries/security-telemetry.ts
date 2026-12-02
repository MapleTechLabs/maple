// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { telemetryPageSpec } from "../../native/pages/security/telemetry"
import {
	TELEMETRY_STATES,
	type TelemetryFixture,
	telemetryIslandFixturePage,
} from "../../native/pages/security/telemetry/fixtures"
import { AppRoute } from "../../route"
import { runtimesOf } from "../security-telemetry-fixture"
import { SECURITY_NOW_MS } from "../../native/pages/security/fixtures"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-telemetry?item=<state>`: the Exposure and Runtimes tabs (Effect UI) in the real
// shell, over the answers their parity baselines are drawn from.

const ITEMS = ["exposure", "exposure-empty", "runtimes", "runtimes-empty"] as const

/** The baselines' states, and Runtimes with nothing reported (Safesight's on-ramp to Maple). */
const STATES: ReadonlyArray<readonly [string, TelemetryFixture]> = [
	...TELEMETRY_STATES,
	[
		"runtimes-empty",
		{ tab: "runtimes", runtimes: Effect.succeed({ ...runtimesOf(SECURITY_NOW_MS), runtimes: [] }) },
	],
]

const LOADING: TelemetryFixture = { tab: "exposure" }

export const lab = nativeShellLab("Security telemetry", {
	path: "/lab/security-telemetry",
	items: ITEMS,
	route: (item) =>
		item === "runtimes" || item === "runtimes-empty"
			? AppRoute.SecurityRuntimes()
			: AppRoute.SecurityExposure(),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(STATES, item, LOADING)
		return defineNativePage("SecurityTelemetry", telemetryIslandFixturePage(fixture), {
			...telemetryPageSpec,
			props: (_route, envelope) => ({ ...securityLabEnvelope(envelope), tab: fixture.tab }),
		})
	},
})
