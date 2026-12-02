// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { OnCallPillLab } from "../shell-pieces-lab"

// `/lab/shell`: the real native shell (fold the sidebar groups, open the side panel) around the
// on-call pill in each of its states, open and on the collapsed rail.

export const lab = nativeShellLab("Shell states", {
	path: "/lab/shell",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/shell" }),
	orgId: "org_lab_shell",
	stateBar: false,
	page: () =>
		labShellPage("LabShellStates", OnCallPillLab, {}, [{ label: "Lab" }, { label: "Shell states" }]),
})
