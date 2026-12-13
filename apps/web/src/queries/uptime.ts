// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An uptime monitor's checks over a window, read from their spans, and the page's refreshes. */
import { UptimeMonitorId } from "@maple/domain"
import { formatWarehouseDateTime } from "@maple/query-client"
import { getUptimeCheckStats } from "@maple/web-data/warehouse/uptime"
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Clock, Effect, Schema } from "effect"
import { CheckStats, UptimeWindow } from "../pages/alerts/uptime-monitor/stats"
import { RetrieveUptimeMonitor } from "./alerts"
import { warehouseRead } from "./warehouse"

const WINDOW_MS = { "1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000 } as const

/** The window's checks, ending when the read runs; only HTTP checks time their phases. */
export class UptimeCheckStats extends Query.Service<UptimeCheckStats>()("maple/UptimeCheckStats", {
	args: {
		orgId: Schema.String,
		monitorId: UptimeMonitorId,
		window: UptimeWindow,
		withPhases: Schema.Boolean,
	},
	success: CheckStats,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(({ monitorId, window, withPhases }) =>
		Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
			warehouseRead(
				getUptimeCheckStats({
					monitorId,
					startTime: formatWarehouseDateTime(Num.subtract(nowMs, WINDOW_MS[window])),
					endTime: formatWarehouseDateTime(nowMs),
					withPhases,
				}),
			),
		).pipe(Effect.map((stats) => ({ ...stats, window }))),
	)
}

/** Reads the monitor again (Try again). */
export class RefreshUptimeMonitor extends Command.Service<RefreshUptimeMonitor>()("uptime/RefreshMonitor", {
	invalidates: () => [RetrieveUptimeMonitor],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the window's checks again (the panels' Try again). */
export class RefreshUptimeStats extends Command.Service<RefreshUptimeStats>()("uptime/RefreshStats", {
	invalidates: () => [UptimeCheckStats],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
