import { Array as Arr, Effect, pipe } from "effect"
import type {
	ServiceOverviewRow,
	ErrorsByTypeRow,
	ListLogsRow,
	ListTracesRow,
	ServiceApdexTimeSeriesRow,
} from "../ch/pipe-rows"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"
import { toLogEntry } from "./row-mappers"
import { aggregateServiceRows, weightedAvg } from "./aggregation"

export const diagnoseService = Effect.fn("Observability.diagnoseService")(function* (input: {
	readonly serviceName: string
	readonly timeRange: TimeRange
	readonly environment?: string
}) {
	const executor = yield* WarehouseExecutor
	const envFilter = input.environment ? { deployment_envs: input.environment } : {}

	if (executor.warmRoute !== undefined) {
		yield* executor.warmRoute
	}

	const [overviewResult, errorsResult, logsResult, tracesResult, apdexResult] = yield* Effect.all(
		[
			executor.query<ServiceOverviewRow>(
				"service_overview",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					...(input.environment && { environments: input.environment }),
				},
				{ profile: "aggregation" },
			),
			executor.query<ErrorsByTypeRow>(
				"errors_by_type",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					services: input.serviceName,
					limit: 10,
					...envFilter,
				},
				{ profile: "aggregation" },
			),
			executor.query<ListLogsRow>(
				"list_logs",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					service: input.serviceName,
					limit: 15,
					...(input.environment && { deployment_env: input.environment }),
				},
				{ profile: "list" },
			),
			executor.query<ListTracesRow>(
				"list_traces",
				{
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					service: input.serviceName,
					limit: 5,
					...(input.environment && { deployment_env: input.environment }),
				},
				{ profile: "list" },
			),
			executor.query<ServiceApdexTimeSeriesRow>(
				"service_apdex_time_series",
				{
					service_name: input.serviceName,
					start_time: input.timeRange.startTime,
					end_time: input.timeRange.endTime,
					bucket_seconds: 300,
					...(input.environment && { deployment_env: input.environment }),
				},
				{ profile: "aggregation" },
			),
		],
		{ concurrency: "unbounded" },
	)

	const agg = aggregateServiceRows(overviewResult.data, input.serviceName)
	const errorRate = agg.throughput > 0 ? agg.errorCount / agg.throughput : 0

	// Weighted by span count: a quiet bucket must not count as much as a busy one.
	const apdexTotals = Arr.reduce(apdexResult.data, { satisfied: 0, tolerating: 0, total: 0 }, (acc, a) => ({
		satisfied: acc.satisfied + a.satisfiedCount,
		tolerating: acc.tolerating + a.toleratingCount,
		total: acc.total + a.totalCount,
	}))
	const avgApdex =
		apdexTotals.total > 0 ? (apdexTotals.satisfied + apdexTotals.tolerating * 0.5) / apdexTotals.total : 0

	return {
		serviceName: input.serviceName,
		timeRange: input.timeRange,
		health: {
			throughput: agg.throughput,
			errorRate,
			errorCount: agg.errorCount,
			p50Ms: weightedAvg(agg.weightedP50, agg.throughput),
			p95Ms: weightedAvg(agg.weightedP95, agg.throughput),
			p99Ms: weightedAvg(agg.weightedP99, agg.throughput),
			apdex: avgApdex,
		},
		topErrors: pipe(
			errorsResult.data,
			Arr.map((e) => ({
				fingerprintHash: e.fingerprintHash,
				label: e.errorLabel,
				count: e.count,
			})),
		),
		recentTraces: pipe(
			tracesResult.data,
			Arr.map((t) => ({
				traceId: t.traceId,
				rootSpanName: t.rootSpanName,
				durationMs: t.durationMicros / 1000,
				hasError: Boolean(t.hasError),
				startTime: t.startTime,
			})),
		),
		recentLogs: pipe(logsResult.data, Arr.map(toLogEntry)),
	}
})
