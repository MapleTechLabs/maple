import { Number as Num, Effect, Schema, Array as Arr } from "effect"
import { McpReadService } from "@maple/backend-observability/mcp/McpReadService"
import { McpServersRequest } from "@maple/domain/http"
import { computeBucketSecondsForRange } from "@maple/query-engine"
import { CurrentMcpTenant } from "../tenant"
import { formatDurationFromMs, formatNumber, percentOf } from "../lib/format"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import type { McpToolRegistrar } from "./types"

const WINDOW = P.timeWindow({ defaultHours: 24 })
const NS_PER_MS = 1_000_000

const nsToMs = (ns: number) =>
	Num.divideUnsafe(Num.round(Num.multiply(Num.divideUnsafe(ns, NS_PER_MS), 100), 0), 100)

export function registerListMcpServersTool(server: McpToolRegistrar) {
	server.define({
		name: "list_mcp_servers",
		title: "List MCP Servers",
		description:
			"List every MCP server service reporting OpenTelemetry MCP SERVER spans (`mcp.method.name`), busiest first, with tool call volume, failure rate, P95 latency, tool count, and top client. Use as an entry point before drilling into one server or tool with `get_mcp_server_overview`.",
		parameters: Schema.Struct({
			...WINDOW.fields,
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing MCP servers", "Checking MCP server activity"],
		handler: Effect.fn("McpTool.listMcpServers")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "list_mcp_servers")
			const tenant = yield* CurrentMcpTenant
			const reads = yield* McpReadService
			yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })

			const bucketSeconds = computeBucketSecondsForRange(st, et)
			const response = yield* reads
				.servers(tenant, new McpServersRequest({ startTime: st, endTime: et, bucketSeconds }))
				.pipe(Effect.catchTags(warehouseReadToMcpHandlers("list_mcp_servers")))

			yield* Effect.annotateCurrentSpan("result.rowCount", response.servers.length)

			return {
				timeRange: { start: st, end: et },
				total: response.servers.length,
				servers: Arr.map(response.servers, (row) => ({
					service: row.service,
					protocolVersion: row.protocolVersion,
					calls: row.calls,
					errors: row.errors,
					errorRate: row.calls === 0 ? 0 : Num.divideUnsafe(row.errors, row.calls),
					p95Ms: nsToMs(row.p95),
					tools: row.tools,
					topClient: row.topClient,
					topClientShare: row.topClientShare,
					lastCallMs: row.lastCallMs,
				})),
			}
		}),
		render: (output) => {
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			const failing = Arr.filter(output.servers, (s) => s.errors > 0).sort((a, b) =>
				Num.subtract(b.errorRate, a.errorRate),
			)
			return {
				title: "MCP servers",
				scope: [["Time range", `${output.timeRange.start} to ${output.timeRange.end}`]],
				...(output.servers.length === 0
					? {
							empty: {
								message: "No MCP servers reported `tools/call` spans in this window.",
								hints: [
									"Widen start_time/end_time.",
									"Servers appear here when they emit OpenTelemetry SERVER spans with `mcp.method.name`.",
								],
							},
						}
					: undefined),
				blocks:
					output.servers.length === 0
						? []
						: [
								doc.text(`Total: ${output.total} MCP server${output.total === 1 ? "" : "s"}`),
								doc.table(
									[
										"Service",
										"Protocol",
										"Tool Calls",
										"Failed",
										"Err %",
										"P95",
										"Tools",
										"Top Client",
									],
									Arr.map(output.servers, (s) => [
										s.service,
										s.protocolVersion || "-",
										formatNumber(s.calls),
										formatNumber(s.errors),
										percentOf(s.errors, s.calls),
										formatDurationFromMs(s.p95Ms),
										formatNumber(s.tools),
										s.topClient === ""
											? "-"
											: `${s.topClient} (${Num.round(Num.multiply(s.topClientShare, 100), 0)}%)`,
									]),
								),
							],
				next: Arr.map((failing.length > 0 ? failing : output.servers).slice(0, 3), (s) =>
					doc.next(
						"get_mcp_server_overview",
						{ service: s.service, ...window },
						`inspect tools, clients, and failures on ${s.service}`,
					),
				),
			}
		},
	})
}
