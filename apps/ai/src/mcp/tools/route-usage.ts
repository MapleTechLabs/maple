import { Number as Num, DateTime, Effect, Schema, Array as Arr, Option, String as Str } from "effect"
import { RouteUsageSort } from "@maple/mcp-outputs"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { formatDurationFromMs, formatNumber, formatPercent, truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc, windowArgs } from "../lib/tool-doc"

const TOOL = "route_usage"
/** The hourly operations rollup keeps a year; 90 days covers "is this route still used?". */
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: Num.multiply(90, 24) })
const MAX_LIMIT = 500
const HOUR_MS = 3_600_000
const MAX_OFFSET = 5000

const ORDER = {
	count: "count",
	least_recent: "lastSeenAsc",
	most_recent: "lastSeenDesc",
} satisfies Record<typeof RouteUsageSort.Type, CH.RouteUsageOrder>

export function registerRouteUsageTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Route Usage",
		description:
			'HTTP endpoints (`METHOD /route`, from `http.route`, falling back to `url.path`) per service with request count, error rate, p95 and first/last seen, over up to 90 days from the operations rollup. Answers "is this route still called, and by how much?" in one call. `sort=least_recent` lists the stalest routes first. Last seen is hour-grained for hours wholly inside the window. Outbound HTTP calls named like an endpoint can appear under the calling service. All span names of one service ranked by a metric: get_service_top_operations.',
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			search: P.optionalText("Case-insensitive substring of the method or route, e.g. `/v1/users`"),
			sort: P.optionalOneOf(RouteUsageSort.literals, "Order of the rows (default count)"),
			limit: P.limit({ default: 25, max: MAX_LIMIT, noun: "routes" }),
			offset: P.offset({ max: MAX_OFFSET }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking route usage", "Finding unused routes"],
		handler: Effect.fn("McpTool.routeUsage")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const sort = params.sort ?? "count"
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.sort": sort,
			})

			const rows = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					const compiled = CH.compile(
						CH.routeUsageQuery({
							...Option.match(Option.fromUndefinedOr(params.service), {
								onNone: () => undefined,
								onSome: (service) => ({ serviceName: service }),
							}),
							...Option.match(Option.fromUndefinedOr(params.environment), {
								onNone: () => undefined,
								onSome: (environment) => ({ environments: [environment] }),
							}),
							...Option.match(Option.fromUndefinedOr(params.search), {
								onNone: () => undefined,
								onSome: (search) => ({ search }),
							}),
							orderBy: ORDER[sort],
							// One extra row says whether another page exists.
							limit: Num.increment(params.limit),
							offset: params.offset,
						}),
						{ orgId: executor.orgId, startTime: st, endTime: et },
						{ rowSchema: CH.routeUsageRowSchema },
					)
					return yield* executor.compiledQuery(compiled, {
						profile: "aggregation",
						context: "routeUsage",
					})
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)

			return {
				timeRange: { start: st, end: et },
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				...Option.match(Option.fromUndefinedOr(params.search), {
					onNone: () => undefined,
					onSome: (search) => ({ search }),
				}),
				sort,
				truncated: rows.length > params.limit,
				offset: params.offset,
				routes: Arr.map(rows.slice(0, params.limit), (row) => {
					const { method, route } = CH.splitEndpointName(row.spanName)
					return {
						service: row.serviceName,
						method,
						route,
						spanCount: row.spanCount,
						errorCount: row.errorCount,
						errorRate: row.spanCount > 0 ? Num.divideUnsafe(row.errorCount, row.spanCount) : 0,
						p95Ms: row.p95DurationMs,
						firstSeen: DateTime.formatIso(row.firstSeen),
						lastSeen: DateTime.formatIso(row.lastSeen),
					}
				}),
			}
		}),
		render: (output) => {
			const { routes } = output
			const top = routes[0]
			const topLastMs =
				top === undefined ? 0 : DateTime.toEpochMillis(DateTime.makeUnsafe(top.lastSeen))
			return {
				title: "Route Usage",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", output.service],
					["Environment", output.environment],
					["Search", output.search],
					["Sort", output.sort],
				],
				...(routes.length === 0
					? {
							empty: {
								message: "No HTTP endpoints matched in this window.",
								hints: [
									"With a specific `search`, an empty result means no matching route was called in this window.",
									"Endpoints come from server spans named `METHOD /route`; check the service with get_service_top_operations.",
								],
							},
						}
					: undefined),
				blocks:
					routes.length === 0
						? []
						: [
								doc.table(
									[
										"Service",
										"Method",
										"Route",
										"Requests",
										"Error rate",
										"P95",
										"First seen",
										"Last seen",
									],
									Arr.map(routes, (r) => [
										r.service,
										r.method,
										truncate(r.route, 80),
										formatNumber(r.spanCount),
										formatPercent(r.errorRate),
										formatDurationFromMs(r.p95Ms),
										r.firstSeen,
										r.lastSeen,
									]),
								),
							],
				...(output.truncated
					? {
							truncation: {
								shown: routes.length,
								noun: `routes from #${Num.increment(output.offset ?? 0)}`,
								// Past the offset cap the call would read this page again; narrow instead.
								...(Num.sum(output.offset ?? 0, routes.length) > MAX_OFFSET
									? undefined
									: {
											next: doc.next(
												TOOL,
												{
													service: output.service,
													environment: output.environment,
													search: output.search,
													sort: output.sort,
													// The same window, so the next page ranks the same routes.
													start_time: output.timeRange.start,
													end_time: output.timeRange.end,
													offset: Num.sum(output.offset ?? 0, routes.length),
													limit: routes.length,
												},
												"the next routes",
											),
										}),
							},
						}
					: undefined),
				next:
					top === undefined
						? output.service === undefined
							? [doc.next("list_services", {}, "check which services report")]
							: [
									doc.next(
										"get_service_top_operations",
										{ service: output.service, ...windowArgs(output) },
										"see its top operations",
									),
								]
						: [
								doc.next(
									"search_traces",
									{
										service: top.service,
										// The name the route was counted by; not every span has a method attribute.
										span_name: Str.trim(`${top.method} ${top.route}`),
										environment: output.environment,
										// Around the newest call: a quiet route has nothing in the default window.
										start_time: formatWarehouseDateTime(Num.subtract(topLastMs, HOUR_MS)),
										end_time: formatWarehouseDateTime(Num.sum(topLastMs, HOUR_MS)),
									},
									`traces for ${top.method} ${truncate(top.route, 40)}`,
								),
							],
			}
		},
	})
}
