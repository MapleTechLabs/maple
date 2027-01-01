import { Number as Num, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import {
	AI_EVALUATOR_NAME_MAX_UNITS,
	AI_SESSION_SEARCH_MAX_CHARS,
	AI_SESSION_SORT_KEYS,
	ListAiSessionsRequest,
} from "@maple/domain/http"
import { ListAgentSessionsOutput } from "@maple/mcp-outputs"
import { formatCost } from "@maple/agent-sessions"
import { AiSessionReadService } from "@maple/backend-observability/ai-sessions/AiSessionReadService"
import { type McpToolRegistrar, McpUnavailableError } from "./types"
import { CurrentMcpTenant } from "../tenant"
import { MCP_SEARCH_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, formatNumber, truncate } from "../lib/format"
import { paddedWindowArgs } from "../lib/agent-sessions"
import { boundedText } from "../lib/agent-tool-analytics"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const MAX_OFFSET = 10_000
const WINDOW = P.timeWindow({ defaultHours: 24, maxHours: MCP_SEARCH_MAX_HOURS })

/** A list filter, trimmed; an empty list is no filter. */
const listFilter = (values: ReadonlyArray<string> | undefined): ReadonlyArray<string> | undefined => {
	const entries = Arr.filter(
		Arr.map(values ?? [], (value) => Str.trim(value)),
		(value) => value !== "",
	)
	return entries.length === 0 ? undefined : entries
}

type Filters = typeof ListAgentSessionsOutput.Type.filters

/** The filters as the parameters that set them, so a next page repeats the call. */
const filterArgs = (filters: Filters) => ({
	vendors: filters.vendors,
	services: filters.services,
	models: filters.models,
	agents: filters.agents,
	tools: filters.tools,
	providers: filters.providers,
	operations: filters.operations,
	search: filters.search,
	has_errors: filters.hasErrors,
	evaluation: filters.evaluation?.name,
	evaluation_verdict: filters.evaluation?.verdict,
	sort_by: filters.sortBy,
	sort_dir: filters.sortDir,
})

export function registerListAgentSessionsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_agent_sessions",
		title: "List Agent Sessions",
		description:
			"List AI agent sessions: LLM agent traces carrying gen_ai/maple_ai attributes. Not browser session replays: those are `search_sessions`. One row per session with its agent, vendor, models, LLM and tool calls, failures, tokens and reported cost. Open one with the `get_agent_session` call the result suggests; it carries the session's window, which makes that read a seek.",
		// Agents sort rather than bound: the page's numeric range, trace-session and environment
		// filters stay off the tool.
		parameters: Schema.Struct({
			...WINDOW.fields,
			vendors: P.optionalList(
				"Vendor ids to match (e.g. eve, vercel_ai_sdk): a row's Vendor column is one",
			),
			services: P.optionalList("Service names to match"),
			models: P.optionalList("Model names to match"),
			agents: P.optionalList("Agent names to match"),
			tools: P.optionalList(
				"Only sessions that called any of these tools (names as `get_agent_tools_overview` lists them)",
			),
			providers: P.optionalList(
				"Only sessions with a call served by any of these providers (`gen_ai.provider.name`, e.g. anthropic, openai, aws.bedrock)",
			),
			operations: P.optionalList(
				"Only sessions with a span of any of these operations (`gen_ai.operation.name`, e.g. chat, embeddings, execute_tool, invoke_agent)",
			),
			search: boundedText(
				"Part of a session id (matched anywhere in it), or a trace id prefix",
				AI_SESSION_SEARCH_MAX_CHARS,
			),
			has_errors: P.optionalFlag("Only sessions with at least one failed agent span"),
			evaluation: boundedText(
				"Only sessions an evaluator scored (`gen_ai.evaluation.name`, as `list_evaluations` lists them), with `evaluation_verdict`. Needs LLM evals",
				AI_EVALUATOR_NAME_MAX_UNITS,
			),
			evaluation_verdict: P.optionalOneOf(
				["pass", "fail"],
				"The verdict the `evaluation` evaluator's latest score must have (default fail)",
			),
			sort_by: P.optionalOneOf(AI_SESSION_SORT_KEYS, "Sort key (default startTime)"),
			sort_dir: P.optionalOneOf(["asc", "desc"], "Sort direction (default desc)"),
			limit: P.limit({ default: 25, max: 100, noun: "sessions" }),
			offset: P.offset({ max: MAX_OFFSET }),
		}),
		aliases: { service: "services" },
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing agent sessions"],
		handler: Effect.fn("McpTool.listAgentSessions")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, "list_agent_sessions")
			const sortBy = params.sort_by ?? "startTime"
			const sortDir = params.sort_dir ?? "desc"
			const { limit, offset } = params
			const lists = {
				vendors: listFilter(params.vendors),
				services: listFilter(params.services),
				models: listFilter(params.models),
				agents: listFilter(params.agents),
				tools: listFilter(params.tools),
				providers: listFilter(params.providers),
				operations: listFilter(params.operations),
			}
			const evaluatorName = params.evaluation === undefined ? "" : Str.trim(params.evaluation)
			const evaluation =
				evaluatorName === ""
					? undefined
					: { name: evaluatorName, verdict: params.evaluation_verdict ?? "fail" }

			const tenant = yield* CurrentMcpTenant
			const reads = yield* AiSessionReadService
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.sort_by": sortBy,
				"maple.ai.limit": limit,
				"maple.ai.offset": offset,
			})

			const page = yield* reads
				.list(
					tenant,
					new ListAiSessionsRequest({
						startTime: st,
						endTime: et,
						limit,
						offset,
						vendorIds: lists.vendors,
						serviceNames: lists.services,
						models: lists.models,
						agentNames: lists.agents,
						toolNames: lists.tools,
						providers: lists.providers,
						operations: lists.operations,
						search: params.search,
						hasErrors: params.has_errors,
						evaluation,
						sortBy,
						sortDir,
					}),
				)
				.pipe(
					Effect.catchTags({
						...warehouseReadToMcpHandlers("list_agent_sessions"),
						"@maple/http/ai-evaluations/LlmEvalsDisabledError": () =>
							Effect.fail(
								new McpUnavailableError({
									message:
										"The `evaluation` filter needs LLM evals, which are not enabled for this organization.",
									capability: "llm_evals",
								}),
							),
					}),
				)

			const sessions = page.data
			yield* Effect.annotateCurrentSpan("result.rowCount", sessions.length)
			// A full page may have more behind it; the client pages the same way.
			const hasMore = sessions.length === limit
			return {
				timeRange: { start: st, end: et },
				sessions,
				pagination: {
					offset,
					limit,
					hasMore,
					...P.nextOffset({ offset: offset, shown: sessions.length, hasMore, max: MAX_OFFSET }),
				},
				filters: {
					...Option.match(Option.fromUndefinedOr(lists.vendors), {
						onNone: () => undefined,
						onSome: (vendors) => ({ vendors }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.services), {
						onNone: () => undefined,
						onSome: (services) => ({ services }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.models), {
						onNone: () => undefined,
						onSome: (models) => ({ models }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.agents), {
						onNone: () => undefined,
						onSome: (agents) => ({ agents }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.tools), {
						onNone: () => undefined,
						onSome: (tools) => ({ tools }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.providers), {
						onNone: () => undefined,
						onSome: (providers) => ({ providers }),
					}),
					...Option.match(Option.fromUndefinedOr(lists.operations), {
						onNone: () => undefined,
						onSome: (operations) => ({ operations }),
					}),
					...Option.match(Option.fromUndefinedOr(params.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...Option.match(Option.fromUndefinedOr(params.has_errors), {
						onNone: () => undefined,
						onSome: (has_errors) => ({ hasErrors: has_errors }),
					}),
					...Option.match(Option.fromUndefinedOr(evaluation), {
						onNone: () => undefined,
						onSome: (evaluation) => ({ evaluation }),
					}),
					sortBy,
					sortDir,
				},
			}
		}),
		render: (output) => {
			const { sessions, pagination } = output
			const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
			return {
				title: "AI agent sessions",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Rows", pagination.offset > 0 ? `from ${Num.increment(pagination.offset)}` : undefined],
				],
				...(sessions.length === 0
					? {
							empty: {
								message: "No AI agent sessions matched the filters.",
								hints: ["Widen start_time/end_time, or drop some filters."],
							},
						}
					: undefined),
				blocks:
					sessions.length === 0
						? []
						: [
								doc.text(
									"Every figure is over the session's AGENT spans; the app's own spans in the same traces are not counted. Errors are agent/tool/turn.",
								),
								doc.table(
									[
										"Session",
										"Agent",
										"Vendor",
										"Started",
										"Duration",
										"LLM calls",
										"Tool calls",
										"Errors",
										"Tokens",
										"Cost",
										"Models",
										"Services",
									],
									Arr.map(sessions, (session) => [
										session.sessionId,
										session.firstAgentName || "—",
										session.vendorId || "—",
										session.startTime,
										formatDurationFromMs(session.durationMs),
										formatNumber(session.llmCalls),
										formatNumber(session.toolCalls),
										`${session.errorSpanCount}/${session.toolErrorCount}/${session.turnErrorCount}`,
										formatNumber(session.totalTokens),
										session.cost > 0 ? formatCost(session.cost) : "—",
										truncate(Arr.join(session.models, ", "), 40),
										truncate(Arr.join(session.serviceNames, ", "), 40),
									]),
								),
							],
				notices: P.pageLimitNotices(pagination, "the time range or the filters"),
				...(pagination.nextOffset === undefined
					? undefined
					: {
							truncation: {
								shown: sessions.length,
								noun: "sessions (the page is full; more may match)",
								next: doc.next(
									"list_agent_sessions",
									{
										...window,
										...filterArgs(output.filters),
										limit: pagination.limit,
										offset: pagination.nextOffset,
									},
									"next page",
								),
							},
						}),
				next: Arr.map(sessions.slice(0, 3), (session) =>
					doc.next(
						"get_agent_session",
						{ session_id: session.sessionId, ...paddedWindowArgs(session) },
						`what happened in ${session.firstAgentName || "this session"}`,
					),
				),
			}
		},
	})
}
