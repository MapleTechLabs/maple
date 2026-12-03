// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { stateOf } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/maintenance?item=`: maintenance windows (Effect UI): the section populated and empty, the
// window dialog new and editing, a delete, and the Silences section unfiltered and filtered to one
// window.

export const lab = hubNativeLab("Maintenance windows", {
	path: "/lab/maintenance",
	items: [
		["list", stateOf("maintenance")],
		["empty", stateOf("maintenance-empty")],
		["dialog-new", stateOf("dialog-new-window")],
		["dialog-edit", stateOf("dialog-edit-window")],
		["delete", stateOf("dialog-delete-window")],
		["silences", stateOf("silences")],
		["silences-filtered", stateOf("silences-window")],
	],
})
