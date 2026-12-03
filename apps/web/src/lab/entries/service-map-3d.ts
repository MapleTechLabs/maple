// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { Lab3d } from "../service-map-3d-lab/Lab3d"

// `/lab/service-map-3d[?failSaves=1]`: the 3D viewport (Effect UI) over the sample topology, inside
// the real shell.

export const lab = nativeShellLab("Service map 3D", {
	path: "/lab/service-map-3d",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/service-map-3d" }),
	orgId: "org_lab_service_map_3d",
	stateBar: false,
	page: () =>
		labShellPage(
			"LabServiceMap3d",
			Lab3d,
			{
				reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
				failSaves: new URLSearchParams(window.location.search).get("failSaves") === "1",
			},
			[{ label: "Lab", href: "/lab" }, { label: "Service map 3D" }],
		),
})
