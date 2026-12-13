// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as DateTime from "effect/DateTime"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { NodesLab } from "../nodes-lab"

// `/lab/nodes`: every provenance-canvas node and edge state, inside the real shell.

export const lab = nativeShellLab("Provenance nodes", {
	path: "/lab/nodes",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/nodes" }),
	orgId: "org_lab_nodes",
	stateBar: false,
	page: () =>
		labShellPage(
			"LabNodes",
			NodesLab,
			{
				nowMs: DateTime.nowUnsafe().epochMilliseconds,
				timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			},
			[{ label: "Node Lab" }],
		),
})
