import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { McpReadService } from "@maple/backend-observability/mcp/McpReadService"
import { McpOverviewRequest, McpToolRequest } from "@maple/domain/http"
import { MCP_CLIENT_KINDS } from "@maple/domain/mcp-clients"
import { computeBucketSecondsForRange } from "@maple/query-engine"
import { CurrentMcpTenant } from "../tenant"
import { formatDurationFromMs, formatNumber, percentOf, truncate } from "../lib/format"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, type DocBlock, type NextCall } from "../lib/tool-doc"
import type { McpToolRegistrar } from "./types"

const WINDOW = P.timeWindow({ defaultHours: 24 })
const NS_PER_MS = 1_000_000
const nsToMs = (ns: number) =>
	Num.divideUnsafe(Num.round(Num.multiply(Num.divideUnsafe(ns, NS_PER_MS), 100), 0), 100)

/** A section's title with its row count, and how many of them its table shows. */
const countedTitle = (title: string, total: number, shown: number): string =>
	total > shown ? `${title} (top ${shown} of ${total})` : `${title} (${total})`

export function registerGetMcpServerOverviewTool(server: McpToolRegistrar) {
	server.define({
		name: "get_mcp_server_overview",
		title: "MCP Server Overview",
		description:
			"Inspect an MCP server's tool calls, failure reasons (`error.type`), latency percentiles, clients (including per-client P50/P95 latency), and protocol methods. Omit `tool` for the server-wide breakdown; set `tool` to drill into one tool's error groups and slowest/failed sample calls (with trace IDs ready for `inspect_trace`). Use `list_mcp_servers` first if you don't know the service name.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.text("MCP server service name (exact `service.name`, from `list_mcp_servers`)"),
			tool: P.optionalText("Exact `gen_ai.tool.name` to drill into error groups and sample calls"),
			client: P.optionalText("Filter by client family name (e.g. Claude Code, Cursor, AI SDK, curl)"),
			kind: P.optionalOneOf(
				MCP_CLIENT_KINDS,
				"Filter by client kind: agent, script, internal, or unknown",
			),
			failing_only: P.optionalFlag("true: include only failed tool calls (`error.type` set)"),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking MCP server overview", "Inspecting MCP server tool calls"],
		handler: Effect.fn("McpTool.getMcpServerOverview")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "get_mcp_server_overview")
			const tenant = yield* CurrentMcpTenant
			const reads = yield* McpReadService
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.mcp.service": params.service,
				"maple.mcp.tool": params.tool ?? "all",
			})

			const bucketSeconds = computeBucketSecondsForRange(st, et)
			const selection = {
				...Option.match(Option.fromUndefinedOr(params.tool), {
					onNone: () => undefined,
					onSome: (tool) => ({ tool }),
				}),
				...Option.match(Option.fromUndefinedOr(params.client), {
					onNone: () => undefined,
					onSome: (client) => ({ client }),
				}),
				...Option.match(Option.fromUndefinedOr(params.kind), {
					onNone: () => undefined,
					onSome: (kind) => ({ kind }),
				}),
				...(params.failing_only === true ? { failingOnly: true } : undefined),
			}

			if (params.tool !== undefined) {
				const response = yield* reads
					.tool(
						tenant,
						new McpToolRequest({
							service: params.service,
							tool: params.tool,
							startTime: st,
							endTime: et,
							bucketSeconds,
							...Option.match(Option.fromUndefinedOr(params.client), {
								onNone: () => undefined,
								onSome: (client) => ({ client }),
							}),
							...Option.match(Option.fromUndefinedOr(params.kind), {
								onNone: () => undefined,
								onSome: (kind) => ({ kind }),
							}),
							...(params.failing_only === true ? { failingOnly: true } : undefined),
						}),
					)
					.pipe(Effect.catchTags(warehouseReadToMcpHandlers("get_mcp_server_overview")))

				const mapCall = (row: (typeof response.slowest)[number]) => ({
					timeMs: row.timeMs,
					client: row.client,
					requestId: row.requestId,
					durationMs: nsToMs(row.durationNs),
					errorType: row.errorType,
					traceId: row.traceId,
					spanId: row.spanId,
				})

				return {
					timeRange: { start: st, end: et },
					service: response.service,
					selection,
					toolDetail: {
						tool: response.tool,
						calls: response.calls,
						errors: response.errors,
						errorRate:
							response.calls === 0 ? 0 : Num.divideUnsafe(response.errors, response.calls),
						clients: response.clients,
						lastCallMs: response.lastCallMs,
						errorGroups: Arr.map(response.errorGroups, (group) => ({
							errorType: group.errorType,
							message: group.message,
							count: group.count,
							clients: group.clients,
							lastSeenMs: group.lastSeenMs,
						})),
						slowest: Arr.map(response.slowest, mapCall),
						failed: Arr.map(response.failed, mapCall),
						recent: Arr.map(response.recent, mapCall),
					},
				}
			}

			const response = yield* reads
				.overview(
					tenant,
					new McpOverviewRequest({
						service: params.service,
						startTime: st,
						endTime: et,
						bucketSeconds,
						...Option.match(Option.fromUndefinedOr(params.client), {
							onNone: () => undefined,
							onSome: (client) => ({ client }),
						}),
						...Option.match(Option.fromUndefinedOr(params.kind), {
							onNone: () => undefined,
							onSome: (kind) => ({ kind }),
						}),
						...(params.failing_only === true ? { failingOnly: true } : undefined),
					}),
				)
				.pipe(Effect.catchTags(warehouseReadToMcpHandlers("get_mcp_server_overview")))

			return {
				timeRange: { start: st, end: et },
				service: response.service,
				selection,
				protocolVersion: response.protocolVersion,
				transport: response.transport,
				totals: {
					calls: response.totals.calls,
					errors: response.totals.errors,
					errorRate:
						response.totals.calls === 0
							? 0
							: Num.divideUnsafe(response.totals.errors, response.totals.calls),
					statusErrors: response.totals.statusErrors,
					p50Ms: nsToMs(response.totals.p50),
					p90Ms: nsToMs(response.totals.p90),
					p95Ms: nsToMs(response.totals.p95),
				},
				tools: Arr.map(response.tools, (row) => ({
					tool: row.tool,
					calls: row.calls,
					errors: row.errors,
					errorRate: row.calls === 0 ? 0 : Num.divideUnsafe(row.errors, row.calls),
					p50Ms: nsToMs(row.p50),
					p90Ms: nsToMs(row.p90),
					p95Ms: nsToMs(row.p95),
					topError: row.topError,
					lastCallMs: row.lastCallMs,
				})),
				clients: Arr.map(response.clients, (row) => ({
					name: row.name,
					kind: row.kind,
					calls: row.calls,
					errors: row.errors,
					errorRate: row.calls === 0 ? 0 : Num.divideUnsafe(row.errors, row.calls),
					p50Ms: nsToMs(row.p50),
					p95Ms: nsToMs(row.p95),
					connects: row.connects,
					sources: row.sources,
					lastSeenMs: row.lastSeenMs,
				})),
				failures: response.failures,
				errorGroups: response.errorGroups,
				methods: Arr.map(response.methods, (row) => ({
					method: row.method,
					calls: row.calls,
					p50Ms: nsToMs(row.p50),
					p95Ms: nsToMs(row.p95),
				})),
			}
		}),
		render: (output) => {
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Service", output.service],
				["Tool", output.selection.tool],
				["Client", output.selection.client],
				["Kind", output.selection.kind],
				["Failing only", output.selection.failingOnly ? "true" : undefined],
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
			]

			if (output.toolDetail !== undefined) {
				const detail = output.toolDetail
				if (detail.calls === 0) {
					return {
						title: `MCP tool ${detail.tool}`,
						scope,
						empty: {
							message: `No calls to \`${detail.tool}\` on ${output.service} in this window.`,
						},
						blocks: [],
						next: [
							doc.next(
								"get_mcp_server_overview",
								{ service: output.service, ...window },
								`see all tools on ${output.service}`,
							),
						],
					}
				}
				const sampleTraces = (detail.failed.length > 0 ? detail.failed : detail.slowest).slice(0, 3)
				const blocks: Array<DocBlock> = [
					doc.fields([
						["Calls", formatNumber(detail.calls)],
						[
							"Failed",
							`${formatNumber(detail.errors)} (${percentOf(detail.errors, detail.calls)})`,
						],
						["Clients", formatNumber(detail.clients)],
					]),
				]
				if (detail.errorGroups.length > 0) {
					blocks.push(
						doc.heading(countedTitle("Failure groups", detail.errorGroups.length, 20)),
						doc.table(
							["Error Type", "Message", "Count", "Clients"],
							Arr.map(detail.errorGroups.slice(0, 20), (g) => [
								g.errorType,
								g.message === null ? "-" : truncate(g.message, 100),
								formatNumber(g.count),
								formatNumber(g.clients),
							]),
						),
					)
				}
				const sampleRows = detail.failed.length > 0 ? detail.failed : detail.slowest
				if (sampleRows.length > 0) {
					blocks.push(
						doc.heading(detail.failed.length > 0 ? "Recent failed calls" : "Slowest calls"),
						doc.table(
							["Client", "Duration", "Result", "Trace ID"],
							Arr.map(sampleRows.slice(0, 10), (c) => [
								c.client,
								formatDurationFromMs(c.durationMs),
								c.errorType ?? "ok",
								c.traceId,
							]),
						),
					)
				}
				return {
					title: `MCP tool ${detail.tool}`,
					scope,
					blocks,
					next: Arr.map(sampleTraces, (c) =>
						doc.next(
							"inspect_trace",
							{ trace_id: c.traceId },
							`inspect trace for ${c.client} (${c.errorType ?? formatDurationFromMs(c.durationMs)})`,
						),
					),
				}
			}

			const totals = output.totals
			if (totals === undefined || totals.calls === 0) {
				return {
					title: `MCP server ${output.service}`,
					scope,
					empty: { message: `No MCP tool calls matched on ${output.service} in this window.` },
					blocks: [],
					next: [doc.next("list_mcp_servers", window, "list active MCP servers")],
				}
			}

			const tools = output.tools ?? []
			const clients = output.clients ?? []
			const errorGroups = output.errorGroups ?? []
			const blocks: Array<DocBlock> = [
				doc.fields([
					["Protocol", output.protocolVersion || undefined],
					["Tool calls", formatNumber(totals.calls)],
					[
						"Failed",
						`${formatNumber(totals.errors)} (${percentOf(totals.errors, totals.calls)}; ${formatNumber(totals.statusErrors)} with span status Error)`,
					],
					[
						"Latency",
						`p50 ${formatDurationFromMs(totals.p50Ms)} · p90 ${formatDurationFromMs(totals.p90Ms)} · p95 ${formatDurationFromMs(totals.p95Ms)}`,
					],
				]),
			]
			if (tools.length > 0) {
				blocks.push(
					doc.heading(`Tools (top ${Num.ReducerMin.combine(tools.length, 25)} of ${tools.length})`),
					doc.table(
						["Tool", "Calls", "Failed", "Err %", "P50", "P95", "Top Error"],
						Arr.map(tools.slice(0, 25), (t) => [
							t.tool,
							formatNumber(t.calls),
							formatNumber(t.errors),
							percentOf(t.errors, t.calls),
							formatDurationFromMs(t.p50Ms),
							formatDurationFromMs(t.p95Ms),
							t.topError ?? "-",
						]),
					),
				)
			}
			if (errorGroups.length > 0) {
				blocks.push(
					doc.heading(countedTitle("Errors by tool & reason", errorGroups.length, 20)),
					doc.table(
						["Error Type", "Tool", "Count", "Clients"],
						Arr.map(errorGroups.slice(0, 20), (e) => [
							e.errorType,
							e.tool ?? "(unnamed)",
							formatNumber(e.count),
							formatNumber(e.clients),
						]),
					),
				)
			}
			if (clients.length > 0) {
				blocks.push(
					doc.heading(countedTitle("Clients", clients.length, 15)),
					doc.table(
						["Client", "Kind", "Calls", "Err %", "P50", "P95"],
						Arr.map(clients.slice(0, 15), (c) => [
							c.name,
							c.kind,
							formatNumber(c.calls),
							percentOf(c.errors, c.calls),
							c.calls === 0 ? "-" : formatDurationFromMs(c.p50Ms),
							c.calls === 0 ? "-" : formatDurationFromMs(c.p95Ms),
						]),
					),
				)
			}
			const methods = output.methods ?? []
			if (methods.length > 0) {
				blocks.push(
					doc.heading(countedTitle("Protocol methods", methods.length, 15)),
					doc.table(
						["Method", "Calls", "P50", "P95"],
						Arr.map(methods.slice(0, 15), (m) => [
							m.method,
							formatNumber(m.calls),
							formatDurationFromMs(m.p50Ms),
							formatDurationFromMs(m.p95Ms),
						]),
					),
				)
			}

			const worstTool = Arr.filter([...tools], (t) => t.errors > 0).sort((a, b) =>
				Num.subtract(b.errorRate, a.errorRate),
			)[0]
			const selectionArgs = {
				...Option.match(Option.fromUndefinedOr(output.selection.client), {
					onNone: () => undefined,
					onSome: (client) => ({ client }),
				}),
				...Option.match(Option.fromUndefinedOr(output.selection.kind), {
					onNone: () => undefined,
					onSome: (kind) => ({ kind }),
				}),
				...(output.selection.failingOnly === true ? { failing_only: true } : undefined),
			}
			const next: Array<NextCall> = []
			if (worstTool !== undefined) {
				next.push(
					doc.next(
						"get_mcp_server_overview",
						{ service: output.service, tool: worstTool.tool, ...selectionArgs, ...window },
						`inspect failures and sample traces for ${worstTool.tool} (${percentOf(worstTool.errors, worstTool.calls)} failed)`,
					),
				)
			}
			if (tools[0] !== undefined && tools[0].tool !== worstTool?.tool) {
				next.push(
					doc.next(
						"get_mcp_server_overview",
						{ service: output.service, tool: tools[0].tool, ...selectionArgs, ...window },
						`inspect busiest tool ${tools[0].tool}`,
					),
				)
			}

			return {
				title: `MCP server ${output.service}`,
				scope,
				blocks,
				next,
			}
		},
	})
}
