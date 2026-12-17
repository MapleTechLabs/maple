import { Array as Arr, Effect, Option, Order, Schema, String as Str } from "effect"
import { serviceDependencies, type ServiceDependency } from "@maple/query-engine/observability"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { formatDurationFromMs, formatNumber, formatPercent } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "service_dependencies"
const WINDOW = P.timeWindow({ defaultHours: 6 })
const DIRECTIONS = ["outbound", "inbound", "both"] as const

const KIND_LABEL = {
	service: "service",
	database: "database",
	http: "http host",
	rpc: "rpc",
	messaging: "messaging",
} as const satisfies Record<ServiceDependency["kind"], string>

/** The span attributes a dependency is read from, for a caller whose list came back empty. */
const NAMING_HINT =
	"A dependency comes from a Client or Producer span that carries `db.system.name` (database), `messaging.system` (messaging), `rpc.system.name` (RPC), or `server.address` or `peer.service` (HTTP host). A call into another traced service needs that service's Server span in the same trace."

type Row = {
	readonly kind: ServiceDependency["kind"]
	readonly name: string
	readonly system?: string
	readonly callCount: number
	readonly estimatedCallCount: number
	readonly errorCount: number
	readonly errorRate: number
	readonly avgDurationMs: number
	readonly p95DurationMs?: number
	readonly maxDurationMs: number
}

const rowOf = (dependency: ServiceDependency): Row => ({
	kind: dependency.kind,
	name: dependency.name,
	...(dependency.system === "" ? undefined : { system: dependency.system }),
	callCount: dependency.callCount,
	estimatedCallCount: dependency.estimatedCallCount,
	errorCount: dependency.errorCount,
	errorRate: dependency.errorRate,
	avgDurationMs: dependency.avgDurationMs,
	...Option.match(Option.fromNullOr(dependency.p95DurationMs), {
		onNone: () => undefined,
		onSome: (p95DurationMs) => ({ p95DurationMs }),
	}),
	maxDurationMs: dependency.maxDurationMs,
})

const calls = (row: Row): string =>
	row.estimatedCallCount > row.callCount
		? `${formatNumber(row.callCount)} (~${formatNumber(row.estimatedCallCount)} est.)`
		: formatNumber(row.callCount)

const p95 = (row: Row): string =>
	Option.match(Option.fromUndefinedOr(row.p95DurationMs), {
		onNone: () => "",
		onSome: formatDurationFromMs,
	})

const byErrorRate: Order.Order<Row> = Order.flip(Order.mapInput(Order.Number, (row: Row) => row.errorRate))

export function registerServiceDependenciesTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Service Dependencies",
		description:
			"What one service calls and which services call it. Outbound rows are other traced services, databases, external HTTP hosts, RPC services and messaging destinations, each with calls, error rate and avg, p95 and max latency. Inbound rows are the calling services. Use it for a service's external and database dependencies, which service_map (traced service-to-service edges across the org) does not list. A service edge has no p95: its rollup stores an average and a max.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.text("The service to read dependencies for (exact `service.name`)"),
			direction: P.optionalOneOf(
				DIRECTIONS,
				"outbound: what the service calls. inbound: the services that call it. Default both",
			),
			environment: P.environment(),
			limit: P.limit({ default: 50, max: 200, noun: "dependencies per direction" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading service dependencies", "Looking at what a service calls"],
		handler: Effect.fn("McpTool.serviceDependencies")(function* (params) {
			// A blank name scopes nothing: the database read would answer for every service.
			if (Str.trim(params.service) === "") {
				return yield* new McpInvalidInputError({
					message: "service is required: the exact `service.name` to read dependencies for.",
					parameter: "service",
					next: [doc.next("list_services", {}, "the service names in this org")],
				})
			}
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			const direction = params.direction ?? "both"
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service,
				"maple.ai.environment": params.environment ?? "all",
				"maple.ai.direction": direction,
			})

			const result = yield* withTenantExecutor(
				serviceDependencies({
					service: params.service,
					timeRange: { startTime: st, endTime: et },
					environment: params.environment,
					direction,
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan({
				"result.outboundCount": result.outbound.length,
				"result.inboundCount": result.inbound.length,
			})

			return {
				timeRange: { start: st, end: et },
				service: params.service,
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				direction,
				outbound: Arr.map(Arr.take(result.outbound, params.limit), rowOf),
				inbound: Arr.map(Arr.take(result.inbound, params.limit), rowOf),
				// A read at its own row limit may have dropped quieter edges before the cut here.
				truncated:
					result.capped ||
					result.outbound.length > params.limit ||
					result.inbound.length > params.limit,
			}
		}),
		render: (output) => {
			const { outbound, inbound } = output
			// A follow-up call stays on the window and environment this answer came from.
			const scope = {
				start_time: output.timeRange.start,
				end_time: output.timeRange.end,
				...Option.match(Option.fromUndefinedOr(output.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
			}
			const shown = [...outbound, ...inbound]
			const failing = Arr.head(
				Arr.sort(
					Arr.filter(outbound, (row) => row.errorRate > 0.01),
					byErrorRate,
				),
			)
			return {
				title: "Service Dependencies",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", output.service],
					["Environment", output.environment],
					["Direction", output.direction],
				],
				...(shown.length === 0
					? {
							empty: {
								message: `No dependencies found for "${output.service}" in this window.`,
								hints: [
									"Check the name with list_services: it must match `service.name` exactly. Widen start_time/end_time, or drop the environment filter.",
									NAMING_HINT,
								],
							},
						}
					: undefined),
				blocks: [
					...(outbound.length === 0
						? []
						: [
								doc.heading(`Calls (${outbound.length})`),
								doc.table(
									["Kind", "Target", "System", "Calls", "Error rate", "Avg", "P95", "Max"],
									Arr.map(outbound, (row) => [
										KIND_LABEL[row.kind],
										row.name,
										row.system ?? "",
										calls(row),
										formatPercent(row.errorRate),
										formatDurationFromMs(row.avgDurationMs),
										p95(row),
										formatDurationFromMs(row.maxDurationMs),
									]),
								),
							]),
					...(inbound.length === 0
						? []
						: [
								doc.heading(`Called by (${inbound.length})`),
								doc.table(
									["Service", "Calls", "Error rate", "Avg", "Max"],
									Arr.map(inbound, (row) => [
										row.name,
										calls(row),
										formatPercent(row.errorRate),
										formatDurationFromMs(row.avgDurationMs),
										formatDurationFromMs(row.maxDurationMs),
									]),
								),
							]),
				],
				...(output.truncated
					? { truncation: { shown: shown.length, noun: "dependencies" } }
					: undefined),
				next: Option.match(failing, {
					onNone: () => [
						doc.next(
							"diagnose_service",
							{ service: output.service, ...scope },
							`health of ${output.service}`,
						),
					],
					onSome: (row) =>
						row.kind === "service"
							? [
									doc.next(
										"diagnose_service",
										{ service: row.name, ...scope },
										"the failing callee",
									),
								]
							: row.kind === "database"
								? [
										doc.next(
											"db_query_volume",
											{ service: output.service, db_system: row.system, ...scope },
											// The read takes no namespace: it covers every one on the system.
											`query shapes of ${output.service} on ${row.system}, every namespace (rows name theirs)`,
										),
									]
								: [
										doc.next(
											"find_errors",
											{ service: output.service, ...scope },
											"errors of the caller while this target fails",
										),
									],
				}),
			}
		},
	})
}
