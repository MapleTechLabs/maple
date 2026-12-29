import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { IngestUsageOutput } from "@maple/mcp-outputs"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { formatNumber } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "ingest_usage"
/** `service_usage` keeps a year of hourly rows. */
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: Num.multiply(365, 24) })

const HOUR_MS = 3_600_000

type UsageRow = typeof IngestUsageOutput.Type.totals

/** Decimal units, as ingest is billed. */
const formatBytes = (bytes: number): string => {
	const units = ["B", "KB", "MB", "GB", "TB"]
	let value = bytes
	let unit = 0
	while (value >= 1000 && unit < Num.decrement(units.length)) {
		value = Num.divideUnsafe(value, 1000)
		unit = Num.increment(unit)
	}
	return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

/** The whole hours a window reads: the rollup counts every hour it touches, both ends included. */
const hoursCounted = (range: { readonly start: string; readonly end: string }): string => {
	const hourOf = (time: string) =>
		Num.multiply(Math.floor(Num.divideUnsafe(parseWarehouseDateTime(time), HOUR_MS)), HOUR_MS)
	return `${formatWarehouseDateTime(hourOf(range.start))} to ${formatWarehouseDateTime(Num.sum(hourOf(range.end), HOUR_MS))}`
}

const toUsageRow = (row: CH.ServiceUsageOutput): UsageRow => ({
	service: row.serviceName,
	traceCount: row.totalTraceCount,
	logCount: row.totalLogCount,
	metricCount: Num.sum(
		Num.sum(Num.sum(row.totalSumMetricCount, row.totalGaugeMetricCount), row.totalHistogramMetricCount),
		row.totalExpHistogramMetricCount,
	),
	traceBytes: row.totalTraceSizeBytes,
	logBytes: row.totalLogSizeBytes,
	metricBytes: Num.sum(
		Num.sum(
			Num.sum(row.totalSumMetricSizeBytes, row.totalGaugeMetricSizeBytes),
			row.totalHistogramMetricSizeBytes,
		),
		row.totalExpHistogramMetricSizeBytes,
	),
	totalBytes: row.totalSizeBytes,
})

const sumRows = (rows: ReadonlyArray<UsageRow>): UsageRow =>
	Arr.reduce(
		rows,
		{
			service: "(all)",
			traceCount: 0,
			logCount: 0,
			metricCount: 0,
			traceBytes: 0,
			logBytes: 0,
			metricBytes: 0,
			totalBytes: 0,
		},
		(acc, row) => ({
			service: acc.service,
			traceCount: Num.sum(acc.traceCount, row.traceCount),
			logCount: Num.sum(acc.logCount, row.logCount),
			metricCount: Num.sum(acc.metricCount, row.metricCount),
			traceBytes: Num.sum(acc.traceBytes, row.traceBytes),
			logBytes: Num.sum(acc.logBytes, row.logBytes),
			metricBytes: Num.sum(acc.metricBytes, row.metricBytes),
			totalBytes: Num.sum(acc.totalBytes, row.totalBytes),
		}),
	)

export function registerIngestUsageTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Ingest Usage",
		description:
			"Telemetry ingested per service over the window: span, log record and metric datapoint counts with their sizes, plus org totals, largest services first. Read from the hourly usage rollup (summed on merge, so totals are exact), so a window up to a year is cheap. Both ends widen to whole hours. Use it for volume or cost questions instead of counting rows with run_sql.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Measuring ingest volume"],
		handler: Effect.fn("McpTool.ingestUsage")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
			})

			const rows = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					const compiled = CH.compile(
						CH.serviceUsageQuery(
							params.service === undefined ? {} : { serviceName: params.service },
						),
						{ orgId: executor.orgId, startTime: st, endTime: et },
						{ rowSchema: CH.serviceUsageRowSchema },
					)
					return yield* executor.compiledQuery(compiled, {
						profile: "aggregation",
						context: "ingestUsage",
					})
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)

			const services = Arr.map(rows, toUsageRow)
			return {
				timeRange: { start: st, end: et },
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				totals: sumRows(services),
				services,
			}
		}),
		render: (output) => {
			const { services, totals } = output
			const cells = (r: UsageRow) => [
				r.service,
				formatNumber(r.traceCount),
				formatNumber(r.logCount),
				formatNumber(r.metricCount),
				formatBytes(r.totalBytes),
			]
			return {
				title: "Ingest Usage",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Hours counted", hoursCounted(output.timeRange)],
					["Service", output.service],
				],
				...(services.length === 0
					? {
							empty: {
								message: "Nothing was ingested in this window.",
								hints: ["Widen start_time/end_time, or check ingest_freshness for a stall."],
							},
						}
					: undefined),
				blocks:
					services.length === 0
						? []
						: [
								doc.table(
									["Service", "Spans", "Log records", "Metric datapoints", "Size"],
									[
										...Arr.map(services, cells),
										...(services.length > 1 ? [cells(totals)] : []),
									],
								),
							],
				next: [doc.next("ingest_freshness", {}, "check whether data is still arriving")],
			}
		},
	})
}
