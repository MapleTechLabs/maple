/** The uptime monitor page's update: retries, pause and resume, Check now, the window and the charts. */
import * as Chart from "@maple/views/charts/chart"
import { formatMs } from "../../../kit/uptime/derive"
import { toast } from "../../../app-requests"
import { RefreshUptimeMonitor, RefreshUptimeStats } from "../../../queries/uptime"
import { canManage, isOwnStats, monitorOf, type UptimeMonitorDef } from "./def"
import { latestValueOf } from "../../../queries/result"
import { CheckMonitorNow, ReadUptimeClock, ToggleMonitorEnabled } from "./messages"

type Update = Parameters<typeof UptimeMonitorDef.make>[0]["update"]

export const uptimeMonitorUpdate: Update = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	TickedPoll: ($) =>
		$.run(ReadUptimeClock.make({}), RefreshUptimeMonitor.make({}), RefreshUptimeStats.make({})),
	ClickedRetry: ($) => $.run(RefreshUptimeMonitor.make({})),
	ClickedRetryStats: ($) => $.run(RefreshUptimeStats.make({})),
	ClickedToggle: ($) => {
		const monitor = monitorOf($.props, $.queries.monitor)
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
		const monitor = monitorOf($.props, $.queries.monitor)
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
		// The bars stay up after a failed poll, so their hover reads the same kept checks.
		const read = latestValueOf($.queries.stats)
		const stats = read !== null && isOwnStats($.props, read) ? read : null
		const hovered = index === null || stats === null ? null : { index, windowEndMs: stats.windowEndMs }
		return hovered?.index === $.model.hoveredCheck?.index &&
			hovered?.windowEndMs === $.model.hoveredCheck?.windowEndMs
			? $.model
			: $.evolve({ hoveredCheck: hovered })
	},
	GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	GotPhaseChartMessage: ($, { message }) =>
		$.evolve({ phaseChart: Chart.update($.model.phaseChart, message) }),
}
