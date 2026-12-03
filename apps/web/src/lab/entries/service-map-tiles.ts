// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { TilesLab } from "../service-map-tiles-lab"

// `/lab/service-map-tiles`: the tile map (Effect UI) inside the real shell.

export const lab = nativeShellLab("Service map tiles", {
	path: "/lab/service-map-tiles",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/service-map-tiles" }),
	orgId: "org_lab_service_map_tiles",
	stateBar: false,
	page: () =>
		labShellPage(
			"LabServiceMapTiles",
			TilesLab,
			{ reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches },
			[{ label: "Lab", href: "/lab" }, { label: "Service map tiles" }],
		),
})
