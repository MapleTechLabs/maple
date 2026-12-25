import type { McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatMetricValue } from "../lib/format-query-result"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, windowArgs } from "../lib/tool-doc"
import { Effect, Number as Num, Schema, Array as Arr, String as Str, Option } from "effect"
import { topOperations } from "@maple/query-engine/observability"
import { TracesMetric } from "@maple/domain/query-engine"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	isMissingServiceOperationsRollup,
	missingWarehouseTable,
} from "@maple/backend-core/warehouse/missing-table"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_SEARCH_MAX_HOURS })

/** The short latency spellings agents send (`p95`), as the metric they mean. */
const MAX_LIMIT = 500

const METRIC_ALIASES = {
	p50: "p50_duration",
	median: "p50_duration",
	p95: "p95_duration",
	p99: "p99_duration",
	avg: "avg_duration",
	errors: "error_rate",
} as const

/**
 * A missing operation rollup, by name: an UNKNOWN_TABLE error for any other table is a
 * real failure, not a reason to rerun on raw spans.
 */
const isMissingOperationsRollup = (error: unknown): boolean =>
	isMissingServiceOperationsRollup(error) &&
	Str.startsWith("service_operations_")(missingWarehouseTable(error) ?? "")

export function registerGetServiceTopOperationsTool(server: McpToolRegistrar) {
	server.define({
		name: "get_service_top_operations",
		title: "Service Top Operations",
		description:
			"The top operations of ONE service (span names, HTTP server spans as `METHOD /route`), ranked by the chosen metric; the result says when `limit` cut the list. Use after diagnose_service to find which operations need attention. " +
			"Names work as `span_name` filters in search_traces and query_data; note query_data group_by=span_name groups by the raw span name (`GET`), not `METHOD /route`. " +
			"For HTTP routes over up to 90 days use route_usage.",
		parameters: Schema.Struct({
			service: P.text("The service (exact `service.name`)"),
			metric: P.optionalOneOf(TracesMetric.literals, "What to rank by (default count)", METRIC_ALIASES),
			environment: P.environment(),
			...WINDOW.fields,
			limit: P.limit({ default: 20, max: MAX_LIMIT, noun: "operations" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Finding top operations", "Ranking a service's operations"],
		handler: Effect.fn("McpTool.getServiceTopOperations")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "get_service_top_operations")
			const metric = params.metric ?? "count"
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service,
				"maple.ai.environment": params.environment ?? "all",
				"maple.ai.metric": metric,
				"maple.ai.limit": params.limit,
			})

			const read = (rawOnly: boolean) =>
				topOperations({
					serviceName: params.service,
					metric,
					timeRange: { startTime: st, endTime: et },
					// One past the limit, to tell a full list from a cut one.
					limit: Num.increment(params.limit),
					rawOnly,
					...Option.match(Option.fromUndefinedOr(params.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environment }),
					}),
				}).pipe(provideWarehouseExecutorFromTenant(tenant))
			// A BYO cluster the capability probe could not inspect may lack the operation rollups.
			const found = yield* read(false).pipe(
				Effect.catchIf(isMissingOperationsRollup, () =>
					Effect.logWarning(
						"service_operations rollup is absent on this cluster; reading raw traces. Apply ClickHouse schema to restore the fast path.",
					).pipe(
						Effect.annotateLogs({ orgId: tenant.orgId }),
						Effect.andThen(Effect.annotateCurrentSpan("query.rollup.fallback", true)),
						Effect.andThen(read(true)),
					),
				),
				Effect.catchTags(warehouseToMcpHandlers("top_operations")),
			)

			const operations = found.slice(0, params.limit)

			return {
				timeRange: { start: st, end: et },
				serviceName: params.service,
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				metric,
				total: operations.length,
				hasMore: found.length > operations.length,
				operations: Arr.map(operations, (op) => ({ name: op.name, value: op.value })),
			}
		}),
		render: (output) => ({
			title: `Top Operations: ${output.serviceName}`,
			scope: [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				["Environment", output.environment],
				["Metric", output.metric],
			],
			...(output.operations.length === 0
				? { empty: { message: "No operations found for this service in the given time range." } }
				: undefined),
			...(output.hasMore === true
				? {
						notices: [
							`Only the top ${output.operations.length} by ${output.metric} are listed${output.operations.length < MAX_LIMIT ? ". Raise `limit` for more." : ", the most this tool returns."}`,
						],
					}
				: undefined),
			blocks:
				output.operations.length === 0
					? []
					: [
							doc.table(
								["Operation", output.metric],
								Arr.map(output.operations, (op) => [
									op.name,
									formatMetricValue(output.metric, op.value),
								]),
							),
						],
			next:
				output.operations.length === 0
					? [
							doc.next(
								"search_traces",
								{ service: output.serviceName, ...windowArgs(output) },
								"search for traces from this service",
							),
							doc.next("list_services", {}, "verify the service name"),
						]
					: [
							...Arr.map(output.operations.slice(0, 3), (op) =>
								doc.next(
									"search_traces",
									{
										service: output.serviceName,
										span_name: op.name,
										...windowArgs(output),
									},
									`find traces for ${op.name}`,
								),
							),
							doc.next(
								"query_data",
								{
									source: "traces",
									kind: "timeseries",
									metric: output.metric,
									service: output.serviceName,
									environments: Option.getOrUndefined(
										Option.map(
											Option.fromUndefinedOr(output.environment),
											(environment) => [environment],
										),
									),
									start_time: output.timeRange.start,
									end_time: output.timeRange.end,
								},
								"chart trend over time",
							),
						],
		}),
	})
}
