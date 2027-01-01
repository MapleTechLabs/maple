import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { CurrentMcpTenant } from "../tenant"
import { MCP_LOG_PATTERN_MAX_HOURS } from "../lib/time"
import { truncate, formatNumber, topKey } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { Effect, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { mineLogPatterns } from "@maple/query-engine/observability"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { LOG_LEVEL_FIELDS, logFilterArgs, logFilterScope, resolveLogFilters } from "../lib/log-filters"

const WINDOW = P.timeWindow({ defaultHours: 6, maxHours: MCP_LOG_PATTERN_MAX_HOURS })

export function registerMineLogPatternsTool(server: McpToolRegistrar) {
	server.define({
		name: "mine_log_patterns",
		title: "Mine Log Patterns",
		description:
			"Cluster log messages into templates (e.g. 'GET /api/users/<*> 200 in <*>ms') with counts and a per-template severity/service breakdown. Use when search_logs would return too many rows to read. It clusters a sample of the most recent matching logs, so pair it with a tight window and selective filters.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			...LOG_LEVEL_FIELDS,
			search: P.optionalText("Substring of the log body, applied before clustering"),
			trace_id: P.optionalText("Only logs under this trace"),
			sample_size: P.limit({
				default: 10_000,
				max: 50_000,
				description: "Recent logs sampled for clustering; more finds rarer templates, costs more",
			}),
			limit: P.limit({ default: 50, max: 200, noun: "patterns" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Grouping log patterns", "Finding common log patterns"],
		handler: Effect.fn("McpTool.mineLogPatterns")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "mine_log_patterns")
			const tenant = yield* CurrentMcpTenant
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"maple.ai.min_severity": params.min_severity ?? "none",
				"maple.ai.environment": params.environment ?? "all",
				"maple.ai.sample_size": params.sample_size,
				"maple.ai.limit": params.limit,
			})
			const resolved = yield* resolveLogFilters(params, { startTime: st, endTime: et })

			const result = yield* mineLogPatterns({
				timeRange: { startTime: st, endTime: et },
				...resolved.input,
				sampleSize: params.sample_size,
				limit: params.limit,
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.catchTags(warehouseToMcpHandlers("mine_log_patterns")),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", result.patterns.length)

			return {
				timeRange: { start: st, end: et },
				totalSampled: result.totalSampled,
				sampleSize: result.sampleSize,
				patternCount: result.patternCount,
				patterns: result.patterns,
				filters: resolved.filters,
			}
		}),
		render: (output) => {
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
				...logFilterScope(output.filters),
			]
			if (output.patterns.length === 0) {
				return {
					title: "Log Patterns",
					scope,
					blocks: [],
					empty: {
						message: "No logs found to cluster in this window.",
						hints: ["Widen start_time/end_time, or drop filters."],
					},
				}
			}
			const hasSeverity = (p: (typeof output.patterns)[number], severity: string) =>
				Arr.some(Rec.keys(p.severityCounts), (k) => Str.toUpperCase(k) === severity)
			const errorPattern = output.patterns.find(
				(p) => hasSeverity(p, "ERROR") || hasSeverity(p, "FATAL"),
			)
			return {
				title: `Log Patterns (${output.patterns.length} templates from ${formatNumber(output.totalSampled)} sampled logs)`,
				scope,
				...(output.sampleSize !== undefined && output.totalSampled >= output.sampleSize
					? {
							notices: [
								`The sample is full: only the newest ${formatNumber(output.totalSampled)} matching logs were read, so older ones in the range may be missing, and the counts are of that sample. Narrow the range or raise sample_size to cover more.`,
							],
						}
					: undefined),
				...(output.patternCount !== undefined && output.patternCount > output.patterns.length
					? {
							truncation: {
								shown: output.patterns.length,
								total: output.patternCount,
								noun: "templates",
							},
						}
					: undefined),
				blocks: [
					doc.text(
						Arr.join(
							Arr.map(
								output.patterns,
								(p) =>
									`${Str.padStart(6)(String(p.count))} ${Str.padEnd(5)(topKey(p.severityCounts))} ${topKey(p.serviceCounts)}: ${truncate(p.template, 140)}`,
							),
							"\n",
						),
					),
				],
				next:
					errorPattern === undefined
						? []
						: [
								doc.next(
									"search_logs",
									{
										// The filters it was mined under, narrowed to its service and to errors.
										...logFilterArgs(output.filters),
										severity: hasSeverity(errorPattern, "ERROR") ? "ERROR" : "FATAL",
										min_severity: undefined,
										service: topKey(errorPattern.serviceCounts),
										start_time: output.timeRange.start,
										end_time: output.timeRange.end,
									},
									"drill into matching error logs",
								),
							],
			}
		},
	})
}
