// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { nonZeroOr } from "@maple/ui/lib/number"
import { defineNativePage } from "../../../native/island"
import { dashboardViewSpec } from "../../../native/pages/dashboards/view"
import { VIEW_DASHBOARD_ID } from "../../../native/pages/dashboards/view/fixtures"
import { AppRoute } from "../../../route"
import { makeBenchBoard } from "../../bench/dashboard-grid-board"
import { installDashboardGridBench } from "../../bench/dashboard-grid-harness"
import type { LabEntry } from "../../define"
import { nativeShellLab } from "../../native-shell-lab"

/**
 * `/lab/bench/dashboard-grid?n=50`: the native dashboard view in edit mode, in the real shell, over
 * an `n`-widget board, timed through `window.__dashboardGridBench` (drag, resize, keyboard
 * rearranging and the first mount). Writes stay local: a drop moves the bench's own board.
 */
export const lab: LabEntry = {
	title: "Dashboard grid bench",
	start: (container) => {
		const startedAt = performance.now()
		const count = nonZeroOr(Number(new URLSearchParams(window.location.search).get("n") ?? "50"), 50)
		const bench = makeBenchBoard(count)
		nativeShellLab("Dashboard grid bench", {
			path: "/lab/bench/dashboard-grid",
			items: ["edit"],
			route: AppRoute.Dashboard({
				dashboardId: AppRoute.Dashboard.fields.dashboardId.make(VIEW_DASHBOARD_ID),
				search: { mode: "edit" },
			}),
			orgId: "org_lab_grid_bench",
			page: () =>
				defineNativePage("DashboardView", bench.page, {
					...dashboardViewSpec,
					props: (route, envelope) => ({
						...envelope,
						dashboardId: VIEW_DASHBOARD_ID,
						search: route.search,
						context: { ...envelope.context, requiresSession: true },
					}),
				}),
		}).start(container)
		// The island mounts outside the lab container, so the harness watches the whole page.
		installDashboardGridBench(document.body, count, { startedAt, layoutWrites: bench.layoutWrites })
	},
}
