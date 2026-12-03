// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HUB_STATES } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/alerts-hub?item=<state>&data=worst`: the alerts hub (Effect UI) inside the real shell, every
// section loading, failing, empty and populated, each permission and dialog state, over the same
// answers its parity baselines are drawn from.

const [first, ...rest] = HUB_STATES

export const lab = hubNativeLab("Alerts hub", {
	path: "/lab/alerts-hub",
	items: first === undefined ? [["inbox", {}]] : [first, ...rest],
})
