// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { stateOf } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/oncall?item=`: the On-call section's schedules (Effect UI), listed and empty, the Inbox's
// who-is-on-call strip, and a schedule's delete confirm. A schedule's page is `/lab/schedule`.

export const lab = hubNativeLab("On-call schedules", {
	path: "/lab/oncall",
	items: [
		["schedules", stateOf("on-call")],
		["schedules-empty", stateOf("on-call-empty")],
		["strip", stateOf("inbox-strip")],
		["delete-schedule", stateOf("dialog-delete-schedule")],
	],
})
