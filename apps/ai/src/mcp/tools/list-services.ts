import type { McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { formatPercent, formatDurationFromMs, formatNumber } from "../lib/format"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, windowArgs } from "../lib/tool-doc"
import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { listServices } from "@maple/query-engine/observability"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"

const WINDOW = P.timeWindow({ defaultHours: 6 })

export function registerListServicesTool(server: McpToolRegistrar) {
	server.define({
		name: "list_services",
		title: "List Services",
		description:
			"List all active services, busiest first, with their service.namespace, entry span count and rate, error rate and P95 latency. Use `compare_periods` for HTTP requests/sec. `namespace` keeps one namespace. Use as an entry point to discover services before drilling down with diagnose_service or get_service_top_operations. Services are what your code reports in traces; Cloudflare zones and Workers, Railway services and PlanetScale databases from connected integrations are in list_infra.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			environment: P.environment(),
			namespace: P.optionalText(
				"Only spans whose resource carries this service.namespace (exact). The Namespace column shows the main namespace of each of a service's environments, so a minor one can match here without being listed",
			),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing services", "Checking which services are reporting"],
		handler: Effect.fn("McpTool.listServices")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "list_services")
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.environment": params.environment ?? "all",
				"maple.ai.namespace": params.namespace ?? "all",
			})

			const services = yield* listServices({
				timeRange: { startTime: st, endTime: et },
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				...Option.match(Option.fromUndefinedOr(params.namespace), {
					onNone: () => undefined,
					onSome: (namespace) => ({ namespace }),
				}),
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.catchTags(warehouseToMcpHandlers("service_overview")),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", services.length)

			return {
				timeRange: { start: st, end: et },
				total: services.length,
				// Busiest first, so a truncated table still shows the services that carry the traffic.
				services: Arr.map(
					[...services].sort((a, b) => Num.subtract(b.throughput, a.throughput)),
					(s) => ({
						name: s.name,
						throughput: s.throughput,
						errorRate: s.errorRate,
						p95Ms: s.p95Ms,
						...(s.namespaces.length === 0 ? undefined : { namespaces: s.namespaces }),
					}),
				),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				...Option.match(Option.fromUndefinedOr(params.namespace), {
					onNone: () => undefined,
					onSome: (namespace) => ({ namespace }),
				}),
			}
		}),
		render: (output) => {
			const minutes = windowMinutes(output.timeRange)
			const unhealthy = Arr.filter(output.services, (s) => s.errorRate > 0).sort((a, b) =>
				b.errorRate !== a.errorRate
					? Num.subtract(b.errorRate, a.errorRate)
					: Num.subtract(b.throughput, a.throughput),
			)
			return {
				title: "Services",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Environment", output.environment],
					["Namespace", output.namespace],
				],
				...(output.services.length === 0
					? {
							empty: {
								message: "No active services found in this time range.",
								hints: [
									output.namespace === undefined
										? "Widen start_time/end_time, or drop the environment filter."
										: "Namespaces are exact: call list_services without `namespace` and read the Namespace column.",
									"Services are what your code reports in traces. Railway services, Cloudflare zones and Workers, and PlanetScale databases from connected integrations are in list_infra.",
								],
							},
						}
					: undefined),
				blocks:
					output.services.length === 0
						? []
						: [
								doc.text(`Total: ${output.total} service${output.total !== 1 ? "s" : ""}`),
								doc.table(
									[
										"Service",
										"Namespace",
										"Entry spans",
										"Spans/min",
										"Error Rate",
										"P95 Latency",
									],
									Arr.map(output.services, (s) => [
										s.name,
										Arr.join(s.namespaces ?? [], ", "),
										formatNumber(s.throughput),
										minutes > 0
											? formatRate(Num.divideUnsafe(s.throughput, minutes))
											: "-",
										formatPercent(s.errorRate),
										formatDurationFromMs(s.p95Ms),
									]),
								),
							],
				next: [
					...Arr.map((unhealthy.length > 0 ? unhealthy : output.services).slice(0, 3), (s) =>
						doc.next(
							"diagnose_service",
							{ service: s.name, ...windowArgs(output) },
							s.errorRate > 0
								? `deep-dive into ${s.name} (${formatPercent(s.errorRate)} errors)`
								: `deep-dive into ${s.name}, the busiest service`,
						),
					),
					...Arr.map(output.services.slice(0, 1), (s) =>
						doc.next(
							"get_service_top_operations",
							{ service: s.name, ...windowArgs(output) },
							`see top endpoints of ${s.name}, the busiest service`,
						),
					),
				],
			}
		},
	})
}

const windowMinutes = (range: { readonly start: string; readonly end: string }): number =>
	Num.divideUnsafe(
		Num.subtract(parseWarehouseDateTime(range.end), parseWarehouseDateTime(range.start)),
		60_000,
	)

const formatRate = (perMinute: number): string =>
	perMinute >= 10 ? formatNumber(Num.round(perMinute, 0)) : perMinute.toFixed(2)
