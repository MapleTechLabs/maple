import { Array as Arr, Effect, Number as Num, Option, Order, String as Str } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import * as CH from "../ch"
import { isMissingWarehouseTable } from "../capabilities"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { TimeRange } from "./types"

export type DependencyKind = "service" | "database" | "http" | "rpc" | "messaging"

/** `outbound`: what the service calls. `inbound`: the services that call it. */
export type DependencyDirection = "outbound" | "inbound" | "both"

export interface ServiceDependency {
	readonly kind: DependencyKind
	/**
	 * The other end: a `service.name`, a database (its namespace, else its system), an HTTP host,
	 * an RPC service or a messaging destination.
	 */
	readonly name: string
	/** The database, RPC or messaging system (`postgresql`, `grpc`, `kafka`). Empty for a service or a host. */
	readonly system: string
	/** Calls on stored spans. */
	readonly callCount: number
	/** Calls scaled by each span's sampling weight. Equal to `callCount` when nothing was sampled. */
	readonly estimatedCallCount: number
	readonly errorCount: number
	/** `errorCount / callCount`, 0 to 1. */
	readonly errorRate: number
	readonly avgDurationMs: number
	/**
	 * Null where the rollup holds no digest to merge: every service edge
	 * (`service_map_edges_hourly` stores a sum and a max), and hours sealed before one was stored.
	 */
	readonly p95DurationMs: number | null
	/** The slowest call in the window, not a percentile. */
	readonly maxDurationMs: number
}

export interface ServiceDependenciesInput {
	readonly service: string
	readonly timeRange: TimeRange
	readonly environment?: string | undefined
	/** Defaults to `outbound`. */
	readonly direction?: DependencyDirection | undefined
}

export interface ServiceDependenciesResult {
	readonly service: string
	/** What the service calls, busiest first. Empty when only `inbound` was asked. */
	readonly outbound: ReadonlyArray<ServiceDependency>
	/** The services that call it, busiest first. Empty when only `outbound` was asked. */
	readonly inbound: ReadonlyArray<ServiceDependency>
	/**
	 * An edge read returned as many rows as it may (`SERVICE_EDGE_ROW_LIMIT`), so quieter
	 * dependencies may be missing from the lists.
	 */
	readonly capped: boolean
}

/** The rows of the three edge reads, as the service map queries return them. */
export interface DependencyEdgeRows {
	readonly serviceEdges: ReadonlyArray<CH.ServiceDependenciesOutput>
	readonly dbEdges: ReadonlyArray<CH.ServiceDbEdgesOutput>
	readonly externalEdges: ReadonlyArray<CH.ServiceExternalEdgesOutput>
}

interface EdgeCounts {
	readonly callCount: number
	readonly errorCount: number
	readonly avgDurationMs: number
	readonly maxDurationMs: number
	readonly estimatedSpanCount: number
}

const dependencyOf = (
	edge: EdgeCounts,
	target: Pick<ServiceDependency, "kind" | "name" | "system">,
	p95DurationMs: number,
): ServiceDependency => ({
	...target,
	callCount: edge.callCount,
	// Hours sealed before the sampling column was added carry no weight and count as unsampled.
	estimatedCallCount: Num.ReducerMax.combine(edge.callCount, Num.round(edge.estimatedSpanCount, 0)),
	errorCount: edge.errorCount,
	errorRate: edge.callCount > 0 ? Num.divideUnsafe(edge.errorCount, edge.callCount) : 0,
	avgDurationMs: edge.avgDurationMs,
	p95DurationMs: p95DurationMs > 0 ? p95DurationMs : null,
	maxDurationMs: edge.maxDurationMs,
})

const KIND_RANK = {
	service: 0,
	database: 1,
	http: 2,
	rpc: 3,
	messaging: 4,
} as const satisfies Record<DependencyKind, number>

/** Busiest first; kind then name break a tie so equal rows keep one order across reads. */
const byCalls: Order.Order<ServiceDependency> = Order.combineAll([
	Order.flip(Order.mapInput(Order.Number, (row: ServiceDependency) => row.callCount)),
	Order.mapInput(Order.Number, (row: ServiceDependency) => KIND_RANK[row.kind]),
	Order.mapInput(Order.String, (row: ServiceDependency) => row.name),
])

/**
 * One list per direction out of the service map's edge rows. Service edges with `service` as the
 * caller, its database edges and its external edges are what it calls; service edges with it as
 * the callee are who calls it.
 */
export const foldServiceDependencies = (
	service: string,
	rows: DependencyEdgeRows,
): Omit<ServiceDependenciesResult, "capped"> => {
	const calls = (edge: CH.ServiceDependenciesOutput) =>
		edge.sourceService === service && edge.targetService !== ""
	const calledBy = (edge: CH.ServiceDependenciesOutput) =>
		edge.targetService === service && edge.sourceService !== "" && edge.sourceService !== service
	const outbound = [
		...Arr.map(Arr.filter(rows.serviceEdges, calls), (edge) =>
			dependencyOf(edge, { kind: "service", name: edge.targetService, system: "" }, 0),
		),
		...Arr.map(
			Arr.filter(rows.dbEdges, (edge) => edge.dbSystem !== ""),
			(edge) =>
				dependencyOf(
					edge,
					{
						kind: "database",
						name: edge.dbNamespace === "" ? edge.dbSystem : edge.dbNamespace,
						system: edge.dbSystem,
					},
					edge.p95DurationMs,
				),
		),
		...Arr.map(
			Arr.filter(rows.externalEdges, (edge) => edge.targetName !== ""),
			(edge) =>
				dependencyOf(
					edge,
					{ kind: edge.targetType, name: edge.targetName, system: edge.targetSystem },
					edge.p95DurationMs,
				),
		),
	]
	const inbound = Arr.map(Arr.filter(rows.serviceEdges, calledBy), (edge) =>
		dependencyOf(edge, { kind: "service", name: edge.sourceService, system: "" }, 0),
	)
	return { service, outbound: Arr.sort(outbound, byCalls), inbound: Arr.sort(inbound, byCalls) }
}

const isMissingMinuteTier = isMissingWarehouseTable(Datasources.serviceMapDbEdgesMinutely)

/**
 * What a service calls and who calls it, over a window: the service map's three edge reads
 * (service to service, databases, external targets) scoped to one service and folded into one
 * list per direction. Each read splices its hourly rollup with the window's partial hours.
 */
export const serviceDependencies = Effect.fn("Observability.serviceDependencies")(function* (
	input: ServiceDependenciesInput,
) {
	const executor = yield* WarehouseExecutor
	const direction = input.direction ?? "outbound"
	yield* Effect.annotateCurrentSpan({
		"maple.query.service": input.service,
		"maple.query.environment": input.environment ?? "all",
		"maple.query.direction": direction,
	})
	const params = {
		orgId: executor.orgId,
		startTime: input.timeRange.startTime,
		endTime: input.timeRange.endTime,
	}
	const scope = {
		serviceName: input.service,
		...Option.match(Option.fromUndefinedOr(input.environment), {
			onNone: () => undefined,
			onSome: (deploymentEnv) => ({ deploymentEnv }),
		}),
	}
	const wantsOutbound = direction !== "inbound"
	const wantsInbound = direction !== "outbound"
	// A blank name would drop the service predicate from the database read and list the whole org's.
	if (Str.trim(input.service) === "") {
		const nothing: ServiceDependenciesResult = {
			service: input.service,
			outbound: [],
			inbound: [],
			capped: false,
		}
		return nothing
	}
	const none = Effect.succeed([])
	const serviceEdgesOf = (query: ReturnType<typeof CH.serviceDependenciesForServiceQuery>) =>
		executor.compiledQuery(CH.compile(query, params), {
			profile: "aggregation",
			context: "serviceDependencies.services",
		})

	// One read per direction: a shared limit would let busy callers push every callee out.
	const calledEdges = serviceEdgesOf(CH.serviceDependenciesForServiceQuery(scope))
	const callerEdges = serviceEdgesOf(CH.serviceDependenciesCallingServiceQuery(scope))
	const dbEdgesAt = (minuteTier: boolean) =>
		executor.compiledQuery(
			CH.compile(CH.serviceDbEdgesForServiceQuery({ ...scope, minuteTier }), params),
			{ profile: "aggregation", context: "serviceDependencies.databases" },
		)
	// A cluster without migration 0049 has no minute tier; the raw shape answers the same.
	const dbEdges = dbEdgesAt(true).pipe(Effect.catchIf(isMissingMinuteTier, () => dbEdgesAt(false)))
	const externalEdges = executor.compiledQuery(CH.serviceExternalEdgesSQL(scope, params), {
		profile: "aggregation",
		context: "serviceDependencies.external",
	})

	if (executor.warmRoute !== undefined) yield* executor.warmRoute
	const [calledRows, callerRows, dbRows, externalRows] = yield* Effect.all(
		[
			wantsOutbound ? calledEdges : none,
			wantsInbound ? callerEdges : none,
			wantsOutbound ? dbEdges : none,
			wantsOutbound ? externalEdges : none,
		],
		{ concurrency: 4 },
	)
	const atLimit = (rows: ReadonlyArray<unknown>) => rows.length >= CH.SERVICE_EDGE_ROW_LIMIT
	const result: ServiceDependenciesResult = {
		...foldServiceDependencies(input.service, {
			serviceEdges: [...calledRows, ...callerRows],
			dbEdges: dbRows,
			externalEdges: externalRows,
		}),
		capped: Arr.some([calledRows, callerRows, dbRows, externalRows], atLimit),
	}
	yield* Effect.annotateCurrentSpan({
		"result.outboundCount": result.outbound.length,
		"result.inboundCount": result.inbound.length,
		"result.capped": result.capped,
	})
	return result
})
