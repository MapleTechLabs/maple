// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { nativeLabPage } from "../../native/lab"
import { NodesLab } from "../nodes-lab"
import { defineStaticShellLab } from "../static-shell-lab"

// `/lab/nodes`: every provenance-canvas node and edge state, inside the real shell.

const nodes = nativeLabPage("nodes", NodesLab, {
	nowMs: Date.now(),
	timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
})

export const lab = defineStaticShellLab("Provenance nodes", {
	currentPath: "/lab/nodes",
	breadcrumbs: [{ label: "Node Lab" }],
	page: (h) => nodes(h),
})
