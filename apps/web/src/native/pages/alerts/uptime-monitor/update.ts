// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime monitor page's update: retries, pause and resume, Check now, the window and the charts. */
import * as Chart from "@maple/views/charts/chart"
import { formatMs } from "../../../../page/kit/uptime/derive"
import { ShowToast } from "../../../app-requests"
import { RefreshUptimeMonitor, RefreshUptimeStats } from "../../../queries/uptime"
import { canManage, type UptimeMonitorDef, valueOf } from "./def"
import { CheckMonitorNow, ToggleMonitorEnabled } from "./messages"

type Update = Parameters<typeof UptimeMonitorDef.make>[0]["update"]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

export const uptimeMonitorUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ClickedRetry: ($) => $.run(RefreshUptimeMonitor.make({})),
	ClickedRetryStats: ($) => $.run(RefreshUptimeStats.make({})),
	ClickedToggle: ($) => {
		const monitor = valueOf($.queries.monitor)
		return monitor === null || $.model.isToggling || !canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isToggling: true }).run(
					ToggleMonitorEnabled.make({
						orgId: $.props.context.orgId,
						monitorId: monitor.id,
						enabled: !monitor.enabled,
					}),
				)
	},
	// The PATCH answers with the monitor as saved: the command writes it into the page's read.
	SucceededToggleMonitor: ($, { monitor }) =>
		$.evolve({ isToggling: false }).run(
			toast("success", monitor.enabled ? "Monitor resumed" : "Monitor paused"),
		),
	FailedToggleMonitor: ($, { failure }) =>
		$.evolve({ isToggling: false }).run(toast("error", "Couldn't update the monitor", failure.message)),
	ClickedCheckNow: ($) => {
		const monitor = valueOf($.queries.monitor)
		return monitor === null ||
			$.model.isChecking ||
			monitor.config.type !== "http" ||
			!canManage($.props, $.queries.grants)
			? $.model
			: $.evolve({ isChecking: true }).run(CheckMonitorNow.make({ config: monitor.config }))
	},
	SucceededCheckMonitorNow: ($, { result }) =>
		$.evolve({ isChecking: false }).run(
			result.ok
				? toast(
						"success",
						"Check passed",
						`${result.status_code ?? "No status"} in ${formatMs(result.duration_ms)}`,
					)
				: toast(
						"error",
						"Check failed",
						result.failed_assertion ?? result.error ?? "The check did not pass.",
					),
		),
	FailedCheckMonitorNow: ($, { failure }) =>
		$.evolve({ isChecking: false }).run(toast("error", "Couldn't run the check", failure.message)),
	// The window is a query arg: a new one reads its checks, the same one reads nothing.
	PickedWindow: ($, { window }) => (window === $.model.window ? $.model : $.evolve({ window })),
	PickedChecksFilter: ($, { filter }) => $.evolve({ checksFilter: filter }),
	HoveredCheck: ($, { index }) => {
		const stats = valueOf($.queries.stats)
		const hovered = index === null || stats === null ? null : { index, windowEndMs: stats.windowEndMs }
		return hovered?.index === $.model.hoveredCheck?.index &&
			hovered?.windowEndMs === $.model.hoveredCheck?.windowEndMs
			? $.model
			: $.evolve({ hoveredCheck: hovered })
	},
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
	GotPhaseChartMessage: ($, { message }) =>
		$.evolve({ phaseChart: Chart.update($.model.phaseChart, message).model }),
}
