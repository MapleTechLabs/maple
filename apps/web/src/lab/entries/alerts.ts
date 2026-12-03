// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ANALYST, stateOf } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/alerts?item=`: the `/alerts` Inbox, Rules and Routing sections (Effect UI) over one fixture
// org, inside the real shell, as an admin, a member or an analyst. Every hub state is
// `/lab/alerts-hub`; the incident page is `/lab/incident`.

export const lab = hubNativeLab("Alerts", {
	path: "/lab/alerts",
	items: [
		["inbox", stateOf("inbox-strip")],
		["rules", stateOf("rules")],
		["routing", stateOf("routing")],
		["member", stateOf("inbox-member")],
		["analyst", { ...stateOf("inbox-analyst"), grants: ANALYST }],
		["anomalies", stateOf("inbox-anomalies")],
	],
})
