import * as Command from "effect/cli/Command"
import * as Argument from "effect/cli/Argument"
import * as Flag from "effect/cli/Flag"
import { Array as Arr, Effect, Option } from "effect"
import * as f from "../lib/flags"
import {
	formatCount,
	formatDuration,
	formatPercent,
	printResult,
	renderFields,
	renderTable,
} from "../lib/output"
import { describeWindow, resolveRangeChecked } from "../core/time"
import * as Ops from "../core/operations"

const pct = formatPercent

const since24h = Flag.String("since").pipe(
	Flag.withDescription("Relative window ending now: 30m, 6h, 24h, 7d (default: 24h)"),
	Flag.withDefault("24h"),
)

const overview = Command.make("overview", {
	service: Argument.String("service").pipe(
		Argument.withDescription("MCP server service name (see `maple mcp`)"),
	),
	tool: Flag.optional(
		Flag.String("tool").pipe(Flag.withDescription("Drill into one tool (`gen_ai.tool.name`)")),
	),
	client: Flag.optional(
		Flag.String("client").pipe(
			Flag.withDescription("Filter by client family (e.g. Claude Code, Cursor)"),
		),
	),
	kind: Flag.optional(
		Flag.String("kind").pipe(
			Flag.withDescription("Filter by client kind: agent, script, internal, unknown"),
		),
	),
	errors: Flag.Boolean("errors").pipe(
		Flag.withDescription("Only failed tool calls (`error.type` set)"),
		Flag.withDefault(false),
	),
	since: since24h,
	start: f.start,
	end: f.end,
}).pipe(
	Command.withDescription(
		"Inspect an MCP server's tools, clients (with P50/P95), and error reasons — or drill into one tool with --tool",
	),
	Command.withExamples([
		{ command: "maple mcp overview maple-ai --format table", description: "Server overview" },
		{
			command: "maple mcp overview maple-ai --tool run_sql --errors --since 6h",
			description: "Error groups and failed trace IDs for one tool",
		},
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const range = yield* resolveRangeChecked(a)
			const result = yield* Ops.getMcpServerOverview({
				range,
				service: a.service,
				tool: Option.getOrUndefined(a.tool),
				client: Option.getOrUndefined(a.client),
				kind: Option.getOrUndefined(a.kind),
				failingOnly: a.errors,
			})
			const filters = Arr.filter(
				[
					Option.match(a.tool, { onNone: () => undefined, onSome: (tool) => `tool=${tool}` }),
					Option.match(a.client, {
						onNone: () => undefined,
						onSome: (client) => `client=${client}`,
					}),
					Option.match(a.kind, { onNone: () => undefined, onSome: (kind) => `kind=${kind}` }),
					a.errors ? "errors only" : undefined,
				],
				(part): part is string => part !== undefined,
			)
			const empty =
				filters.length === 0
					? `No MCP tool calls for ${a.service} in ${describeWindow(a, range)}`
					: `No MCP tool calls for ${a.service} matching ${Arr.join(filters, ", ")} in ${describeWindow(a, range)}`
			yield* printResult(result, {
				empty,
				isEmpty: (data) =>
					data.toolDetail !== undefined
						? data.toolDetail.calls === 0
						: (data.totals?.calls ?? 0) === 0,
				table: (data) => {
					if (data.toolDetail !== undefined) {
						const d = data.toolDetail
						const sections: Array<{ title?: string; body: string }> = [
							{
								body: renderFields([
									["Service", data.service],
									["Tool", d.tool],
									["Calls", formatCount(d.calls)],
									["Failed", `${formatCount(d.errors)} (${pct(d.errorRate)})`],
									["Clients", formatCount(d.clients)],
								]),
							},
						]
						if (d.errorGroups.length > 0) {
							sections.push({
								title: "Error groups",
								body: renderTable(
									[
										{ header: "ERROR TYPE", cell: (g) => g.errorType },
										{ header: "MESSAGE", cell: (g) => g.message ?? "-", maxWidth: 60 },
										{
											header: "COUNT",
											cell: (g) => formatCount(g.count),
											align: "right",
										},
										{
											header: "CLIENTS",
											cell: (g) => formatCount(g.clients),
											align: "right",
										},
									],
									d.errorGroups,
								),
							})
						}
						const samples = d.failed.length > 0 ? d.failed : d.slowest
						if (samples.length > 0) {
							sections.push({
								title: d.failed.length > 0 ? "Failed calls" : "Slowest calls",
								body: renderTable(
									[
										{ header: "CLIENT", cell: (c) => c.client },
										{
											header: "DURATION",
											cell: (c) => formatDuration(c.durationMs),
											align: "right",
										},
										{ header: "RESULT", cell: (c) => c.errorType ?? "ok" },
										{ header: "TRACE ID", cell: (c) => c.traceId },
									],
									samples,
								),
							})
						}
						return sections
					}
					const totals = data.totals
					const summaryFields: Array<[string, string]> = [
						["Service", data.service],
						...(data.protocolVersion
							? [["Protocol", data.protocolVersion] as [string, string]]
							: []),
						["Tool calls", formatCount(totals?.calls ?? 0)],
						["Failed", `${formatCount(totals?.errors ?? 0)} (${pct(totals?.errorRate ?? 0)})`],
						...(totals === undefined
							? []
							: [
									[
										"Latency",
										`p50 ${formatDuration(totals.p50Ms)} · p90 ${formatDuration(totals.p90Ms)} · p95 ${formatDuration(totals.p95Ms)}`,
									] as [string, string],
								]),
					]
					const sections: Array<{ title?: string; body: string }> = [
						{ body: renderFields(summaryFields) },
					]
					if ((data.tools?.length ?? 0) > 0) {
						sections.push({
							title: "Tools",
							body: renderTable(
								[
									{ header: "TOOL", cell: (t) => t.tool, maxWidth: 40 },
									{ header: "CALLS", cell: (t) => formatCount(t.calls), align: "right" },
									{ header: "FAILED", cell: (t) => pct(t.errorRate), align: "right" },
									{ header: "P50", cell: (t) => formatDuration(t.p50Ms), align: "right" },
									{ header: "P95", cell: (t) => formatDuration(t.p95Ms), align: "right" },
									{ header: "TOP ERROR", cell: (t) => t.topError ?? "-" },
								],
								data.tools ?? [],
							),
						})
					}
					if ((data.errorGroups?.length ?? 0) > 0) {
						sections.push({
							title: "Errors by tool & reason",
							body: renderTable(
								[
									{ header: "ERROR TYPE", cell: (e) => e.errorType },
									{ header: "TOOL", cell: (e) => e.tool ?? "(unnamed)", maxWidth: 40 },
									{ header: "COUNT", cell: (e) => formatCount(e.count), align: "right" },
									{
										header: "CLIENTS",
										cell: (e) => formatCount(e.clients),
										align: "right",
									},
								],
								data.errorGroups ?? [],
							),
						})
					}
					if ((data.clients?.length ?? 0) > 0) {
						sections.push({
							title: "Clients",
							body: renderTable(
								[
									{ header: "CLIENT", cell: (c) => c.name },
									{ header: "KIND", cell: (c) => c.kind },
									{ header: "CALLS", cell: (c) => formatCount(c.calls), align: "right" },
									{
										header: "P50",
										cell: (c) => (c.calls === 0 ? "-" : formatDuration(c.p50Ms)),
										align: "right",
									},
									{
										header: "P95",
										cell: (c) => (c.calls === 0 ? "-" : formatDuration(c.p95Ms)),
										align: "right",
									},
									{ header: "FAILED", cell: (c) => pct(c.errorRate), align: "right" },
								],
								data.clients ?? [],
							),
						})
					}
					return sections
				},
			})
		}),
	),
)

export const mcp = Command.make("mcp", {
	since: since24h,
	start: f.start,
	end: f.end,
}).pipe(
	Command.withDescription(
		"Monitor MCP servers reporting OpenTelemetry MCP spans (`maple mcp overview <service>` drills in)",
	),
	Command.withExamples([
		{ command: "maple mcp --format table", description: "Active MCP servers in the last 24h" },
		{ command: "maple mcp overview maple-ai --since 6h", description: "Tools, clients, and failures" },
	]),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const range = yield* resolveRangeChecked(a)
			const result = yield* Ops.listMcpServers({ range })
			yield* printResult(result, {
				empty: `No MCP servers reported tool calls in ${describeWindow(a, range)}`,
				isEmpty: (data) => data.servers.length === 0,
				table: (data) => [
					{
						body: renderTable(
							[
								{ header: "SERVER", cell: (s) => s.service },
								{ header: "PROTOCOL", cell: (s) => s.protocolVersion || "-" },
								{ header: "CALLS", cell: (s) => formatCount(s.calls), align: "right" },
								{ header: "FAILED", cell: (s) => pct(s.errorRate), align: "right" },
								{ header: "P95", cell: (s) => formatDuration(s.p95Ms), align: "right" },
								{ header: "TOOLS", cell: (s) => formatCount(s.tools), align: "right" },
								{ header: "TOP CLIENT", cell: (s) => s.topClient || "-" },
							],
							data.servers,
						),
					},
				],
			})
		}),
	),
	Command.withSubcommands([overview]),
)
