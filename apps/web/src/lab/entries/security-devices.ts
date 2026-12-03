// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { devicesPageSpec } from "../../native/pages/security/devices"
import { DEVICES_STATES, devicesIslandFixturePage } from "../../native/pages/security/devices/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-devices?item=<state>`: the Devices page (Effect UI) in the real shell, over the
// answers its parity baselines are drawn from.

const ITEMS = [
	"premium",
	"free",
	"two-sources",
	"not-connected",
	"first-sync",
	"auth-failed",
	"sync-error",
	"all-clear",
	"all-clear-stale",
	"forbidden",
	"error",
	"loading",
] as const

export const lab = nativeShellLab("Security devices", {
	path: "/lab/security-devices",
	items: ITEMS,
	route: AppRoute.SecurityDevices(),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage(
			"SecurityDevices",
			devicesIslandFixturePage(stateNamed(DEVICES_STATES, item, null)),
			{
				...devicesPageSpec,
				props: (_route, envelope) => securityLabEnvelope(envelope),
			},
		),
})
