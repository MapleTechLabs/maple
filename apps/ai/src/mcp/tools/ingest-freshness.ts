import { Number as Num, Effect, Schema, Array as Arr } from "effect"
import { IngestFreshnessOutput } from "@maple/domain/mcp-outputs"
import { INGEST_FRESHNESS_MAX_HOURS, ingestFreshness } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { formatNumber } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "ingest_freshness"
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: INGEST_FRESHNESS_MAX_HOURS })

type Row = (typeof IngestFreshnessOutput.Type)["signals"][number]

const formatLag = (seconds: number): string =>
	seconds < 120
		? `${seconds}s`
		: seconds < 7200
			? `${Num.round(Num.divideUnsafe(seconds, 60), 0)}m`
			: `${Num.round(Num.divideUnsafe(seconds, 3600), 0)}h`

const STATUS_TEXT = {
	receiving: "receiving",
	delayed: "delayed",
	stalled: "STALLED",
	none: "none in window",
} satisfies Record<Row["status"], string>

export function registerIngestFreshnessTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Ingest Freshness",
		description:
			"Newest received timestamp per signal (traces, logs, metrics) for the whole org, with the lag behind end_time and the last hour that had data. Use it before reading silence as an outage: one service gone quiet while its signals keep arriving is the service, every signal stalled at once is ingest. Timestamps in the last hour of the window are exact for logs and metrics and minute-grained for traces; older activity is hour-grained. Which source stopped: list_ingest_sources; whether the setup is configured correctly: audit_setup.",
		parameters: Schema.Struct({ ...WINDOW.fields }),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking ingest freshness"],
		handler: Effect.fn("McpTool.ingestFreshness")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			// The read is shared with the CLI's `maple freshness`, which runs it on the local store.
			const result = yield* withTenantExecutor(
				ingestFreshness({ timeRange: { startTime: st, endTime: et } }),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			return {
				timeRange: { start: result.timeRange.startTime, end: result.timeRange.endTime },
				probeWindow: { start: result.probeWindow.startTime, end: result.probeWindow.endTime },
				signals: result.signals,
			}
		}),
		render: (output) => {
			const stalled = Arr.filter(output.signals, (s) => s.status === "stalled")
			const live = Arr.filter(output.signals, (s) => s.status === "receiving" || s.status === "delayed")
			return {
				title: "Ingest Freshness",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Exact timestamps from", output.probeWindow.start],
				],
				blocks: [
					doc.table(
						[
							"Signal",
							"Status",
							"Last received",
							"Lag",
							"Last hour with data",
							"Events in window",
						],
						Arr.map(output.signals, (s) => [
							s.signal,
							STATUS_TEXT[s.status],
							s.lastSeen ?? "",
							s.lagSeconds === undefined ? "" : formatLag(s.lagSeconds),
							s.lastHourWithData ?? "",
							formatNumber(s.windowCount),
						]),
					),
					...(stalled.length > 0 && live.length === 0
						? [
								doc.text(
									"Every signal that was arriving has stopped: suspect ingest or the exporters, not one service.",
								),
							]
						: stalled.length > 0
							? [
									doc.text(
										`${Arr.join(
											Arr.map(stalled, (s) => s.signal),
											", ",
										)} stopped while ${Arr.join(
											Arr.map(live, (s) => s.signal),
											", ",
										)} kept arriving: check that signal's exporter.`,
									),
								]
							: []),
				],
				next: [doc.next("list_services", {}, "see which services are still reporting")],
			}
		},
	})
}
