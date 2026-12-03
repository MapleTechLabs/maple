// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { stateOf } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/slos?item=`: the SLOs section (Effect UI), populated, empty, loading and failed. One SLO's
// page is `/lab/slo`.

export const lab = hubNativeLab("SLOs", {
	path: "/lab/slos",
	items: [
		["tab", stateOf("slos")],
		["tab-empty", stateOf("slos-empty")],
		["loading", stateOf("slos-loading")],
		["failed", stateOf("slos-failed")],
	],
})
