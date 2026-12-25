import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { CurrentMcpTenant } from "../tenant"
import { MCP_LOG_PATTERN_MAX_HOURS } from "../lib/time"
import {
	checkComparisonWindows,
	deployWindows,
	rejectBoundsWithDeploy,
	resolveComparisonWindows,
	trimComparisonWindows,
	type Period,
} from "../lib/deploys"
import { countOf, truncate, formatNumber, topKey } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { CompareLogPatternsOutput } from "@maple/mcp-outputs"
import { compareLogPatterns } from "@maple/query-engine/observability"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { LOG_LEVEL_FIELDS, logFilterArgs, logFilterScope, resolveLogFilters } from "../lib/log-filters"

const TOOL = "compare_log_patterns"

type Output = typeof CompareLogPatternsOutput.Type
type Row = Output["patterns"][number]

const lengthMs = (p: Period) => Num.subtract(parseWarehouseDateTime(p.et), parseWarehouseDateTime(p.st))

/** The longest run of literal tokens in a template: a body substring that finds its logs. */
export const templateProbe = (template: string): string | undefined => {
	const runs = Arr.map(Str.split(template, /\S*<[^>]*>\S*/), Str.trim)
	const best = Arr.reduce(runs, "", (acc, run) => (run.length > acc.length ? run : acc))
	// Cut, never ellipsised: the probe is a body substring, and no body contains "...".
	return best.length >= 4 ? Str.slice(0, 80)(best) : undefined
}

const describeChange = (p: Row): string => {
	const counts = `${formatNumber(p.before.estimated)} -> ${formatNumber(p.after.estimated)}`
	return p.ratio === undefined ? counts : `${counts} (${p.ratio}x share)`
}

export function registerCompareLogPatternsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Compare Log Patterns",
		description:
			"What changed in the logs between two windows: log templates that are new, gone, or whose share of the logs at least doubled or halved. Use after a deploy (`since_deploy` with `service`), around an incident (`around_time`), or between any two periods. Each side samples the logs nearest the boundary (the previous period's newest, the current period's oldest) and both are clustered together, so a template means the same on both sides; error-level logs cluster apart from the rest. Changes are judged on share of logs, so a traffic rise alone flags nothing.",
		parameters: Schema.Struct({
			since_deploy: P.optionalFlag(
				"Compare the hour after `service`'s newest deploy (up to now) with the same length before it. Use around_time for rollbacks, mixed revision and version-only histories, or first observations at the trace retention boundary. Omit other period bounds",
			),
			around_time: P.optionalWindowBound(
				"Compare the 30 minutes before this time with the 30 minutes after it; overrides the four period bounds",
			),
			current_start: P.optionalWindowBound(
				"Start of the current period (default: 1 hour before current_end)",
			),
			current_end: P.optionalWindowBound("End of the current period (default: now)"),
			previous_start: P.optionalWindowBound(
				"Start of the previous period (default: the current period's length before previous_end)",
			),
			previous_end: P.optionalWindowBound("End of the previous period (default: current_start)"),
			service: P.service(),
			environment: P.environment(),
			...LOG_LEVEL_FIELDS,
			search: P.optionalText("Substring of the log body, applied before clustering"),
			sample_size: P.limit({
				default: 5_000,
				max: 25_000,
				description:
					"Logs sampled per period, nearest the boundary; more covers more of each period, costs more",
			}),
			limit: P.limit({ default: 30, max: 100, noun: "changed patterns" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Comparing log patterns", "Diffing logs across a deploy"],
		handler: Effect.fn("McpTool.compareLogPatterns")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			yield* rejectBoundsWithDeploy(params)
			if (params.since_deploy === true && params.service === undefined) {
				return yield* new McpInvalidInputError({
					message:
						"`since_deploy` needs `service`: the service whose newest deploy splits the windows.",
					parameter: "service",
					example: '{"since_deploy":true,"service":"checkout"}',
				})
			}
			const fromDeploy =
				params.since_deploy === true && params.service !== undefined
					? yield* deployWindows(TOOL, params.service, params.environment)
					: undefined
			// Sampling reads the logs nearest the boundary, so an over-long period loses only its far end.
			const { windows, trimmed } = trimComparisonWindows(
				fromDeploy ?? (yield* resolveComparisonWindows(params)),
				MCP_LOG_PATTERN_MAX_HOURS,
			)
			const deploy = fromDeploy?.deploy
			yield* checkComparisonWindows(windows, MCP_LOG_PATTERN_MAX_HOURS)

			// A deploy scopes the comparison to the deployed service in the environment it shipped to.
			const environment = params.environment ?? deploy?.environment
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.environment": environment ?? "all",
				"maple.ai.since_deploy": params.since_deploy === true,
				"maple.ai.window_minutes": Num.round(Num.divideUnsafe(lengthMs(windows.current), 60_000), 0),
				"maple.ai.sample_size": params.sample_size,
			})

			const resolved = yield* resolveLogFilters(
				{ ...params, environment },
				{ startTime: windows.previous.st, endTime: windows.current.et },
			)
			const result = yield* compareLogPatterns({
				before: { startTime: windows.previous.st, endTime: windows.previous.et },
				after: { startTime: windows.current.st, endTime: windows.current.et },
				...resolved.input,
				sampleSize: params.sample_size,
				limit: params.limit,
			}).pipe(
				provideWarehouseExecutorFromTenant(tenant),
				Effect.catchTags(warehouseToMcpHandlers(TOOL)),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", result.patterns.length)

			const window = (w: typeof result.before) => ({
				timeRange: { start: w.timeRange.startTime, end: w.timeRange.endTime },
				totalLogs: w.totalLogs,
				sampled: w.sampled,
				...Option.match(Option.fromUndefinedOr(w.sampleCoverage), {
					onNone: () => undefined,
					onSome: (sampleCoverage) => ({
						sampleCoverage: {
							start: sampleCoverage.startTime,
							end: sampleCoverage.endTime,
						},
					}),
				}),
			})
			return {
				before: window(result.before),
				after: window(result.after),
				...Option.match(Option.fromUndefinedOr(deploy), {
					onNone: () => undefined,
					onSome: (deploy) => ({ deploy }),
				}),
				sampleSize: result.sampleSize,
				patterns: result.patterns,
				changed: result.changed,
				unchanged: result.unchanged,
				filters: resolved.filters,
				...Option.match(Option.fromUndefinedOr(environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				...(trimmed.length === 0 ? undefined : { trimmed }),
			}
		}),
		render: (output) => ({ ...renderComparison(output), notices: output.trimmed ?? [] }),
	})
}

const renderComparison = (output: Output) => {
	const w = (x: Output["before"]) =>
		`${x.timeRange.start} to ${x.timeRange.end} (${countOf(x.totalLogs, "log")}, ${formatNumber(x.sampled)} sampled${x.sampleCoverage === undefined ? "" : ` from ${x.sampleCoverage.start} to ${x.sampleCoverage.end}`})`
	const scope: ReadonlyArray<readonly [string, string | undefined]> = [
		[
			"Deploy",
			Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(output.deploy),
					(deploy) =>
						`${deploy.service} ${deploy.serviceVersion ?? Str.slice(0, 7)(deploy.commitSha)} in ${deploy.environment}, first seen ${deploy.firstSeen}`,
				),
			),
		],
		["Before", w(output.before)],
		["After", w(output.after)],
		...logFilterScope(output.filters),
	]
	const deployNext =
		output.deploy === undefined
			? []
			: [
					...(output.deploy.commitSha
						? [
								doc.next(
									"compare_commits",
									{
										service: output.deploy.service,
										environment: output.deploy.environment,
									},
									"list the commits this deploy shipped",
								),
							]
						: []),
					doc.next(
						"compare_operations",
						{
							service: output.deploy.service,
							since_deploy: true,
							environment: output.deploy.environment,
						},
						"see which of the service's operations changed with the deploy",
					),
				]
	if (output.before.sampled === 0 || output.after.sampled === 0) {
		const empty = Arr.filter([output.before, output.after], (x) => x.sampled === 0)
		const sides = Arr.join(
			Arr.map(empty, (x) => (x === output.before ? "before" : "after")),
			" and ",
		)
		const bodiless = Arr.some(empty, (x) => x.totalLogs > 0)
		return {
			title: "Log Pattern Changes",
			scope,
			blocks: [],
			empty: {
				message: bodiless
					? `No log bodies to cluster in the ${sides} window${empty.length > 1 ? "s" : ""} (${Arr.join(
							Arr.map(empty, (x) => `${countOf(x.totalLogs, "log")}, 0 with a body`),
							"; ",
						)}).`
					: `No logs in the ${sides} window${empty.length > 1 ? "s" : ""}, so there is nothing to compare.`,
				hints: bodiless
					? ["These logs carry their content in attributes, not the body; search_logs shows them."]
					: ["Widen the windows, drop filters, or check ingest_freshness for a gap."],
			},
			next: deployNext,
		}
	}
	if (output.patterns.length === 0) {
		return {
			title: "Log Pattern Changes",
			scope,
			blocks: [],
			empty: {
				message: `No log template changed significantly between the samples (${countOf(output.unchanged, "template")} compared).`,
				hints:
					output.before.sampled < output.before.totalLogs ||
					output.after.sampled < output.after.totalLogs
						? ["Raise sample_size to cover more of each period, or narrow with service/severity."]
						: ["Every log in both periods was compared; widen the periods to compare more."],
			},
			next: deployNext,
		}
	}
	const counts = Arr.filterMap(["new", "up", "gone", "down"] as const, (c) => {
		const n = Arr.filter(output.patterns, (p) => p.change === c).length
		return n === 0 ? Result.failVoid : Result.succeed(`${n} ${c}`)
	})
	const lead = Arr.findFirst(output.patterns, (p) => p.change === "new" || p.change === "up")
	const probe = Option.flatMapNullishOr(lead, (p) => templateProbe(p.template))
	return {
		title: `Log Pattern Changes (${Arr.join(counts, ", ")})`,
		scope,
		...(output.changed > output.patterns.length
			? {
					truncation: {
						shown: output.patterns.length,
						total: output.changed,
						noun: "changed templates",
					},
				}
			: undefined),
		blocks: [
			doc.table(
				["Change", "Before -> after (est.)", "Severity", "Service", "Template"],
				Arr.map(output.patterns, (p) => [
					Str.toUpperCase(p.change),
					describeChange(p),
					topKey(p.severityCounts),
					topKey(p.serviceCounts),
					truncate(p.template, 140),
				]),
			),
			doc.text(
				`${output.unchanged === 0 ? "Every compared template changed" : `${countOf(output.unchanged, "other template")} did not change significantly`}. Counts are each template's share of its period's sample, scaled to the period's total.`,
			),
		],
		next: [
			...(Option.isSome(lead) && Option.isSome(probe)
				? [
						doc.next(
							"search_logs",
							{
								// The filters both periods were read under, narrowed to the template.
								...logFilterArgs(output.filters),
								service: topKey(lead.value.serviceCounts),
								search: probe.value,
								start_time: output.after.timeRange.start,
								end_time: output.after.timeRange.end,
							},
							"read the logs behind the top emerging template",
						),
					]
				: []),
			...deployNext,
		],
	}
}
