import { Number as Num, Array as Arr, Effect, Order, pipe, Record } from "effect"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { ListServicesInput, ListedService } from "./types"
import { aggregateServiceRows, estimatedCounts, weightedAvg } from "./aggregation"

/**
 * A service's namespaces, busiest first by the throughput of its rows together. Each row holds
 * the dominant namespace of one (service, environment), so a second namespace inside one
 * environment is not listed.
 */
const namespacesOf = (
	rows: ReadonlyArray<{ readonly serviceNamespace: string } & Parameters<typeof estimatedCounts>[0]>,
): ReadonlyArray<string> =>
	pipe(
		Arr.filter(rows, (row) => row.serviceNamespace !== ""),
		Arr.groupBy((row) => row.serviceNamespace),
		Record.map((group) =>
			Arr.reduce(group, 0, (total, row) => Num.sum(total, estimatedCounts(row).throughput)),
		),
		Record.toEntries,
		Arr.sort(Order.mapInput(Order.flip(Order.Number), ([, throughput]: [string, number]) => throughput)),
		Arr.map(([namespace]) => namespace),
	)

export const listServices = Effect.fn("Observability.listServices")(function* (input: ListServicesInput) {
	const executor = yield* WarehouseExecutor

	yield* Effect.annotateCurrentSpan("maple.query.environment", input.environment ?? "all")

	const result = yield* executor.query(
		"service_overview",
		{
			start_time: input.timeRange.startTime,
			end_time: input.timeRange.endTime,
			...(input.environment && { environments: input.environment }),
			...(input.namespace && { service_namespace: input.namespace }),
		},
		{ profile: "aggregation" },
	)

	const services = pipe(
		result.data,
		Arr.groupBy((r) => r.serviceName),
		Record.map((group) => ({ ...aggregateServiceRows(group), namespaces: namespacesOf(group) })),
		Record.toEntries,
		Arr.map(([name, svc]): ListedService => ({
			name,
			namespaces: svc.namespaces,
			throughput: Num.round(svc.throughput, 0),
			errorCount: Num.round(svc.errorCount, 0),
			errorRate: svc.throughput > 0 ? Num.divideUnsafe(svc.errorCount, svc.throughput) : 0,
			p50Ms: weightedAvg(svc.weightedP50, svc.throughput),
			p95Ms: weightedAvg(svc.weightedP95, svc.throughput),
			p99Ms: weightedAvg(svc.weightedP99, svc.throughput),
		})),
		Arr.sort((a: ListedService, b: ListedService) =>
			b.throughput > a.throughput ? -1 : b.throughput < a.throughput ? 1 : 0,
		),
	)

	yield* Effect.annotateCurrentSpan("result.serviceCount", services.length)

	return services
})
