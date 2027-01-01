import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { queryWarehouse, withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import { formatNumber, truncate, untrustedName, untrustedText } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { Effect, Schema, Array as Arr, Option } from "effect"
import { MetricType } from "@maple/domain/query-engine"
import { listMetricsWithTemporality } from "@maple/query-engine/observability"
import { examplePromqlFor, promqlNamesFor } from "@maple/query-engine/promql"

const MAX_OFFSET = 10_000
const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_DISCOVERY_MAX_HOURS })

interface MetricSummaryRow {
	readonly metricType: string
	readonly metricCount: number | string
	readonly dataPointCount: number | string
}

export function registerListMetricsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_metrics",
		title: "List Metrics",
		description:
			"Discover custom metrics with their type, unit, description, monotonicity, temporality, data volume and PromQL names. Pass a discovered `metric_name` and `metric_type` to query_data source=metrics, or a PromQL name to query_promql. " +
			"`temporalities` says how a sum or histogram reports: `cumulative` points are running totals, so on a monotonic sum use metric=rate or metric=increase and never metric=sum (it adds the same total once per sample); `delta` points are the change since the last one, so metric=sum is the total and rate and increase work too. Both listed means sources disagree: rate and increase handle each. Absent means unknown (a gauge, or data from before temporality was recorded): treat a monotonic sum as cumulative.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			search: P.optionalText("Substring of the metric name"),
			metric_type: P.optionalOneOf(MetricType.literals, "Only metrics of this type"),
			offset: P.offset({ max: MAX_OFFSET }),
			limit: P.limit({ default: 50, max: 500, noun: "metrics" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing metrics", "Looking up metrics"],
		handler: Effect.fn("McpTool.listMetrics")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "list_metrics")
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.metric_type": params.metric_type ?? "all",
				"maple.ai.limit": params.limit,
				"maple.ai.offset": params.offset,
			})

			const [metricsResult, summaryResult] = yield* Effect.all(
				[
					withTenantExecutor(
						listMetricsWithTemporality({
							timeRange: { startTime: st, endTime: et },
							serviceName: params.service,
							search: params.search,
							metricType: params.metric_type,
							offset: params.offset,
							limit: params.limit,
						}),
					).pipe(Effect.catchTags(warehouseToMcpHandlers("list_metrics"))),
					queryWarehouse<MetricSummaryRow>("metrics_summary", {
						start_time: st,
						end_time: et,
						service: params.service,
					}),
				],
				{ concurrency: "unbounded" },
			)

			const metrics = metricsResult
			yield* Effect.annotateCurrentSpan("result.rowCount", metrics.length)

			const hasMore = metrics.length === params.limit
			return {
				timeRange: { start: st, end: et },
				pagination: {
					offset: params.offset,
					limit: params.limit,
					hasMore,
					...P.nextOffset({
						offset: params.offset,
						shown: metrics.length,
						hasMore,
						max: MAX_OFFSET,
					}),
				},
				summary: Arr.map(summaryResult.data, (s) => ({
					metricType: s.metricType,
					metricCount: Number(s.metricCount),
					dataPointCount: Number(s.dataPointCount),
				})),
				metrics: Arr.map(metrics, (m) => ({
					metricName: m.metricName,
					metricType: m.metricType,
					serviceName: m.serviceName,
					metricUnit: m.metricUnit || "",
					...(m.metricDescription ? { metricDescription: m.metricDescription } : undefined),
					isMonotonic: Boolean(m.isMonotonic),
					// Absent when unknown: a gauge has none, and hours from before the column name none.
					...(m.temporalities.length > 0 ? { temporalities: m.temporalities } : undefined),
					dataPointCount: Number(m.dataPointCount),
					promqlNames: promqlNamesFor({
						metricName: m.metricName,
						metricType: m.metricType,
						isMonotonic: Boolean(m.isMonotonic),
						unit: m.metricUnit,
					}),
				})),
				filters: {
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					...Option.match(Option.fromUndefinedOr(params.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...Option.match(Option.fromUndefinedOr(params.metric_type), {
						onNone: () => undefined,
						onSome: (metric_type) => ({ metricType: metric_type }),
					}),
				},
			}
		}),
		render: (output) => {
			const filters = output.filters ?? {}
			// `metrics_summary` is scoped only by service, NOT by search/metric_type. Printing those
			// totals next to an empty filtered result reads as a contradiction, so suppress them.
			const hasNarrowingFilter = filters.search !== undefined || filters.metricType !== undefined
			const showSummary =
				output.summary.length > 0 && (output.metrics.length > 0 || !hasNarrowingFilter)
			const filterDesc = Arr.join(
				Arr.filter(
					[
						Option.getOrUndefined(
							Option.map(
								Option.fromUndefinedOr(filters.search),
								(search) => `name contains "${search}"`,
							),
						),
						Option.getOrUndefined(
							Option.map(
								Option.fromUndefinedOr(filters.metricType),
								(metricType) => `type=${metricType}`,
							),
						),
						Option.getOrUndefined(
							Option.map(
								Option.fromUndefinedOr(filters.service),
								(service) => `service=${service}`,
							),
						),
					],
					(part) => part !== undefined,
				),
				", ",
			)
			const pagination = output.pagination
			return {
				title: "Available Metrics",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", filters.service],
					["Search", filters.search],
					["Type", filters.metricType],
				],
				...(output.metrics.length === 0
					? {
							empty: {
								message:
									filterDesc === ""
										? "No metrics found in this time range."
										: `No metrics found matching ${filterDesc} in this time range.`,
								hints: ["Widen start_time/end_time, or loosen the search and type filters."],
							},
						}
					: undefined),
				blocks: [
					...(showSummary
						? [
								doc.table(
									["Type", "Metrics", "Data Points"],
									Arr.map(output.summary, (s) => [
										s.metricType,
										formatNumber(s.metricCount),
										formatNumber(s.dataPointCount),
									]),
								),
							]
						: []),
					...(output.metrics.length === 0
						? []
						: [
								doc.table(
									[
										"Name",
										"PromQL",
										"Type",
										"Monotonic",
										"Temporality",
										"Service",
										"Unit",
										"Data Points",
										"Description",
									],
									Arr.map(output.metrics, (m) => [
										untrustedName(m.metricName, 200),
										m.promqlNames.length === 0
											? "-"
											: truncate(Arr.join(m.promqlNames, ", "), 90),
										m.metricType,
										m.isMonotonic ? "yes" : "-",
										m.temporalities === undefined ? "-" : Arr.join(m.temporalities, ", "),
										m.serviceName,
										m.metricUnit || "-",
										formatNumber(m.dataPointCount),
										m.metricDescription === undefined
											? "-"
											: untrustedText(m.metricDescription, 160),
									]),
								),
							]),
				],
				notices: P.pageLimitNotices(pagination, "the search, service or type filter"),
				...(pagination?.nextOffset === undefined
					? undefined
					: {
							truncation: {
								shown: output.metrics.length,
								noun: "metrics",
								next: doc.next(
									"list_metrics",
									{
										start_time: output.timeRange.start,
										end_time: output.timeRange.end,
										service: filters.service,
										search: filters.search,
										metric_type: filters.metricType,
										offset: pagination.nextOffset,
										limit: pagination.limit,
									},
									"the next page",
								),
							},
						}),
				next: [
					...Arr.flatMap(output.metrics.slice(0, 1), (m) => {
						const query = examplePromqlFor({ ...m, unit: m.metricUnit })
						return query === undefined
							? []
							: [
									doc.next(
										"query_promql",
										{
											query,
											start_time: output.timeRange.start,
											end_time: output.timeRange.end,
										},
										"query it with PromQL",
									),
								]
					}),
					...Arr.map(output.metrics.slice(0, 3), (m) =>
						doc.next(
							"query_data",
							{
								source: "metrics",
								kind: "timeseries",
								metric_name: m.metricName,
								metric_type: m.metricType,
								metric: m.metricType === "sum" && m.isMonotonic ? "rate" : "avg",
								service: filters.service,
								start_time: output.timeRange.start,
								end_time: output.timeRange.end,
							},
							"chart this metric",
						),
					),
				],
			}
		},
	})
}
