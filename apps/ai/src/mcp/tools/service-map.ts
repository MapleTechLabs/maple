import type { McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { formatNumber, formatDurationFromMs, formatPercent } from "../lib/format"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, windowArgs } from "../lib/tool-doc"
import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import { serviceMap } from "@maple/query-engine/observability"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"

const WINDOW = P.timeWindow({ defaultHours: 6 })

const errorRateOf = (edge: { readonly callCount: number; readonly errorCount: number }): number =>
	edge.callCount > 0 ? Num.divideUnsafe(edge.errorCount, edge.callCount) : 0

export function registerServiceMapTool(server: McpToolRegistrar) {
	server.define({
		name: "service_map",
		title: "Service Map",
		description:
			"Show service-to-service dependencies with call counts, error rates, and latency per edge. Use to understand system architecture and identify problematic inter-service calls. Only edges between traced services: one service's databases, external HTTP hosts, RPC and messaging targets are in service_dependencies.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(
				"Only edges involving this service, as source or target (exact `service.name`)",
			),
			environment: P.environment(),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Loading the service map", "Mapping service dependencies"],
		handler: Effect.fn("McpTool.serviceMap")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "service_map")
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.environment": params.environment ?? "all",
			})

			const edges = yield* serviceMap({
				timeRange: { startTime: st, endTime: et },
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.catchTags(warehouseToMcpHandlers("service_dependencies")),
			)

			const serviceCount = new Set(Arr.flatMap(edges, (e) => [e.sourceService, e.targetService])).size

			return {
				timeRange: { start: st, end: et },
				edges: Arr.map(edges, (e) => ({
					sourceService: e.sourceService,
					targetService: e.targetService,
					callCount: e.callCount,
					errorCount: e.errorCount,
					avgDurationMs: e.avgDurationMs,
					maxDurationMs: e.maxDurationMs,
				})),
				serviceCount,
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
			}
		}),
		render: (output) => {
			const errorTargets = Arr.filter(
				Arr.map(output.edges, (e) => ({ service: e.targetService, errorRate: errorRateOf(e) })),
				(e) => e.errorRate > 0.01,
			)
				.sort((a, b) => Num.subtract(b.errorRate, a.errorRate))
				.slice(0, 2)
			const window = windowArgs(output)
			return {
				title: "Service Map",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", output.service],
					["Environment", output.environment],
				],
				...(output.edges.length === 0
					? {
							empty: {
								message: `No service dependencies found${output.service === undefined ? "" : ` involving "${output.service}"`} in this window.`,
								hints: [
									"Widen start_time/end_time, or drop the service and environment filters.",
									"An edge needs the callee's server span in the caller's trace. Calls to a service that does not continue the trace (no context propagation, or it reports elsewhere) only show as client spans whose server.address or url.full names its host: service_dependencies lists those per calling service.",
								],
							},
						}
					: undefined),
				blocks:
					output.edges.length === 0
						? []
						: [
								doc.text(`Services: ${output.serviceCount} | Edges: ${output.edges.length}`),
								doc.table(
									[
										"Source → Target",
										"Calls",
										"Errors",
										"Error Rate",
										"Avg Duration",
										"Max Duration",
									],
									Arr.map(output.edges, (e) => [
										`${e.sourceService} → ${e.targetService}`,
										formatNumber(e.callCount),
										formatNumber(e.errorCount),
										formatPercent(errorRateOf(e)),
										formatDurationFromMs(e.avgDurationMs),
										formatDurationFromMs(e.maxDurationMs),
									]),
								),
							],
				...(output.edges.length < SERVICE_EDGE_ROW_LIMIT
					? undefined
					: {
							notices: [
								`Only the ${SERVICE_EDGE_ROW_LIMIT} busiest edges are shown.${output.service === undefined ? " Pass service to see a quieter service's edges." : ""}`,
							],
						}),
				next:
					errorTargets.length > 0
						? Arr.map(errorTargets, (e) =>
								doc.next(
									"diagnose_service",
									{ service: e.service, ...window },
									"investigate high error rate dependency",
								),
							)
						: [doc.next("list_services", window, "see all services with health metrics")],
			}
		},
	})
}
