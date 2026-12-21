import { describe, expect, it } from "vitest"
import { Effect, Array as Arr, String as Str, Option } from "effect"
import { compileUnsafe, QueryBuilderDefect, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	aiSessionDetailsQuery,
	aiSessionDetailsSlices,
	aiSessionDistributionsQuery,
	aiSessionFacetsQuery,
	idSearchPattern,
	mergeAiSessionDetails,
	aiSessionPageQuery,
	aiSessionPageRanksOnIndex,
	aiSessionRankQuery,
	AI_SPAN_ATTRIBUTE_MAX_CHARS,
	aiSessionSpansQuery,
	aiSessionSpansRowSchema,
	aiSessionSummaryQuery,
	aiSessionWindowQuery,
	aiTraceSpansQuery,
	aiTraceWindowQuery,
} from "./ai-sessions"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-08-18 00:00:00",
	endTime: "2026-08-19 23:59:59",
}

const spanParams = { ...params, sessionId: "wrun_01M0CSAEW96BH2W9185XZPRPKH" }

const TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"
const traceParams = { ...params, traceId: TRACE_ID }

// The trace's session key as the builder qualifies it: by the subquery each read takes it from.
const sessionKey = (source: string, traceSource = source) =>
	`if(${source}.rawSessionId = '', concat('trace:', ${traceSource}.traceId), ${source}.rawSessionId)`

/** The extent of one page's agent spans — what `aiSessionPageQuery` reports
 *  as the rows' bounds and the only window the fan-out is ever run over.
 *  Inside the caller's, by construction: the page was ranked within it. */
const FAN_OUT_START = "2026-08-18 10:00:00"
const FAN_OUT_END = "2026-08-18 12:00:00"

/** One slice of the page's padded extent — the bounds one fan-out read seeks in. */
const SPANS_START = "2026-08-18 09:00:00.000000000"
const SPANS_END = "2026-08-18 13:00:00.000000000"

/** The details read's ENTIRE param set — the caller's window is not among them. */
const listParams = {
	orgId: params.orgId,
	fanOutStart: FAN_OUT_START,
	fanOutEnd: FAN_OUT_END,
	spansStart: SPANS_START,
	spansEnd: SPANS_END,
}

/** A page of two sessions, one of each kind — the details read never runs without one. */
const listOpts = {
	sessionIds: ["wrun_01M0CSAEW96BH2W9185XZPRPKH", `trace:${TRACE_ID}`],
}

const decodeRows = <T>(compiled: CompiledQuery<T>, rows: ReadonlyArray<Record<string, unknown>>) =>
	Effect.runSync(compiled.decodeRows(rows))

/** `OrgId = 'x'` on every level that reads a table — a subquery contributes
 *  nothing to the outer query's scope. */
const orgPredicateCount = (sql: string) => Str.split("OrgId = 'org_1'")(sql).length - 1

describe("aiSessionPageQuery", () => {
	it("ranks the page on ai_trace_index alone, never on the spans", () => {
		{
			const { sql } = compileUnsafe(aiSessionPageQuery(), params)

			// The whole point of the split: this is the only read that sees the
			// caller's window, so it must stay on the filtered projection. The moment
			// it touches the fan-out table it costs what the single-read shape cost —
			// 5–15s on a day, killed on a month (see the file header).
			expect.soft(sql).toContain("FROM ai_trace_index")
			expect.soft(sql).not.toContain("FROM traces")
			expect.soft(sql).not.toContain("FROM trace_index")
			expect.soft(sql).not.toContain("SpanAttributes")
		}
		{
			// resolves the trace's session key, then groups the traces into sessions
			const { sql } = compileUnsafe(aiSessionPageQuery(), params)

			// Per trace first, because sessionless-ness is a property of the TRACE:
			// keyed per index row, every non-turn agent span would become its own
			// `trace:` session. Only then is the key grouped over.
			expect.soft(sql).toContain("max(ai_trace_index.SessionId) AS rawSessionId")
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the per-trace session key the page groups by
			expect.soft(sql).toContain(`${sessionKey("index_traces")} AS sessionId`)
			expect.soft(sql).toContain("GROUP BY traceId")
			expect.soft(sql).toContain("GROUP BY sessionId")
		}
		{
			// is org-scoped, and escapes an org id carrying a quote
			const compiled = compileUnsafe(aiSessionPageQuery(), params)
			expect.soft(compiled.tenantScope).toBe("single-tenant")
			expect.soft(orgPredicateCount(compiled.sql)).toBe(1)

			expect
				.soft(compileUnsafe(aiSessionPageQuery(), { ...params, orgId: OrgId.make("org'evil") }).sql)
				.toContain("OrgId = 'org\\'evil'")
		}
		{
			// tests every counted filter per trace, one per index column
			const { sql } = compileUnsafe(
				aiSessionPageQuery({
					deploymentEnvs: ["production"],
					models: ["gpt-5.5", "claude-sonnet-5"],
					agentNames: ["billing-agent"],
					toolNames: ["send_email"],
					search: "  wrun01M0  ",
				}),
				params,
			)
			const [where, having] = Str.split("GROUP BY traceId")(sql)

			// Per trace, not per row: a model sits on the chat span and a tool on the
			// tool span, so a row predicate ANDing the two can never match. The
			// grouping is what lets one facet's value and another's combine.
			expect.soft(having).toContain("countIf(ai_trace_index.DeploymentEnv IN ('production')) > 0")
			expect
				.soft(having)
				.toContain("countIf(ai_trace_index.Model IN ('gpt-5.5', 'claude-sonnet-5')) > 0")
			expect.soft(having).toContain("countIf(ai_trace_index.AgentName IN ('billing-agent')) > 0")
			expect.soft(having).toContain("countIf(ai_trace_index.ToolName IN ('send_email')) > 0")
			expect
				.soft(having)
				.toContain(
					"countIf((ai_trace_index.SessionId LIKE '%wrun01M0%' OR ai_trace_index.TraceId LIKE 'wrun01M0%')) > 0",
				)
			expect.soft(where).not.toContain(" IN ('")
			expect.soft(where).not.toContain("LIKE")
		}
		{
			// ranks a page off the session level alone
			const { sql } = compileUnsafe(
				aiSessionRankQuery({ limit: 25, offset: 50, hasErrors: true }),
				params,
			)
			expect(sql).toContain("HAVING errorAgentSpans > 0")
			expect(sql).toContain("ORDER BY agentStart DESC, sessionId ASC")
			expect(sql).toContain("LIMIT 25")
			expect(sql).toContain("OFFSET 50")
			expect(sql).toContain(`Timestamp >= '${params.startTime}'`)
			// Usage ranks only once every session is netted, which is the page read.
			expect(aiSessionPageRanksOnIndex({ sortBy: "durationMs" })).toBe(true)
			expect(aiSessionPageRanksOnIndex({ sortBy: "cost" })).toBe(false)
			expect(aiSessionPageRanksOnIndex({ tokensMin: 1 })).toBe(false)
			expect(() => aiSessionRankQuery({ sortBy: "cost" })).toThrow(/cannot rank on usage/)
		}
		{
			// reads a ranked page over the page's own bounds, its sessions alone
			const bounds = {
				orgId: params.orgId,
				fanOutStart: "2026-08-19 10:00:00",
				fanOutEnd: "2026-08-19 11:00:00",
				endTime: "2026-08-19 10:45:00",
			}
			const { sql } = compileUnsafe(
				aiSessionPageQuery({
					sessionIds: ["wrun_a", "trace:abc"],
					limit: 25,
					offset: 50,
					hasErrors: true,
				}),
				bounds,
			)
			expect(sql).toContain(`Timestamp >= '${bounds.fanOutStart}'`)
			expect(sql).toContain(`Timestamp <= '${bounds.fanOutEnd}'`)
			// The page's last span may end past the window; none may start past it.
			expect(sql).toContain(`Timestamp <= '${bounds.endTime}'`)
			// Per trace and before the select list, so no other session is netted.
			expect(sql).toContain(
				"AND if(max(ai_trace_index.SessionId) = '', concat('trace:', ai_trace_index.TraceId), max(ai_trace_index.SessionId)) IN ('wrun_a', 'trace:abc')",
			)
			// Ranked, filtered and cut already; the order is still the page's.
			expect(sql).not.toContain("LIMIT")
			expect(sql).not.toContain("errorAgentSpans > 0")
			expect(sql).toContain("ORDER BY agentStart DESC, sessionId ASC")
			expect(() => aiSessionPageQuery({ sessionIds: [] })).toThrow(/needs the ranked session ids/)
		}
	})

	it("filters the ranked row with HAVING, after the session grouping", () => {
		const { sql } = compileUnsafe(
			aiSessionPageQuery({
				hasErrors: true,
				excludeTraceSessions: true,
				durationMinMs: 1_000,
				durationMaxMs: 60_000,
				costMin: 0.5,
				costMax: 2,
				tokensMin: 100,
				tokensMax: 200_000,
				llmCallsMin: 1,
				llmCallsMax: 40,
				toolCallsMin: 2,
				toolCallsMax: 9,
			}),
			params,
		)

		// The measures the session level has: HAVING on the ranked row.
		const having = Str.slice(
			Option.getOrThrow(Str.indexOf("GROUP BY sessionId")(sql)),
			Option.getOrThrow(Str.indexOf(") AS ranked_sessions")(sql)),
		)(sql)
		expect(having).toContain("HAVING errorAgentSpans > 0")
		expect(having).toContain("NOT (sessionId LIKE 'trace:%')")
		expect(having).toContain("agentDurationMs >= 1000")
		expect(having).toContain("agentDurationMs <= 60000")
		expect(having).toContain("toolCalls >= 2")
		expect(having).toContain("toolCalls <= 9")
		expect(having).not.toContain("cost")
		// The usage measures exist only once netted and summed: WHERE on that
		// level, which then has to see every session — no LIMIT below it.
		const where = Str.slice(
			Option.getOrThrow(Str.indexOf(") AS netted_sessions")(sql)),
			Option.getOrThrow(Str.indexOf("ORDER BY")(sql)),
		)(sql)
		expect(where).toContain("WHERE cost >= 0.5")
		expect(where).toContain("cost <= 2")
		expect(where).toContain("totalTokens >= 100")
		expect(where).toContain("totalTokens <= 200000")
		expect(where).toContain("llmCalls >= 1")
		expect(where).toContain("llmCalls <= 40")
		expect(having).not.toContain("LIMIT")
		expect(Str.slice(Option.getOrThrow(Str.indexOf("ORDER BY")(sql)))(sql)).toContain("LIMIT 50")
	})
})

it("idSearchPattern", () => {
	// strips what the list row shows around a trace session id
	expect.soft(idSearchPattern("trace:7f3a4b5c…")).toBe("7f3a4b5c%")
	expect
		.soft(idSearchPattern("trace:7f3a4b5c6d7e8f901234567890abcdef"))
		.toBe("7f3a4b5c6d7e8f901234567890abcdef%")

	// escapes LIKE syntax so a pasted id matches literally
	expect.soft(idSearchPattern("50%_off\\")).toBe("50\\%\\_off\\\\%")
})

it("aiSessionDetailsQuery", () => {
	{
		// restricts both index reads to the page's sessions, escaping the ids
		const { sql } = compileUnsafe(
			aiSessionDetailsQuery({
				sessionIds: ["wrun_01M0CSAEW96BH2W9185XZPRPKH", "sess'evil"],
			}),
			listParams,
		)

		// The ids come back off the page's own rows, but they are session ids a
		// vendor chose, so the escaping is what stands between one and the query.
		expect
			.soft(sql)
			.toContain(`${sessionKey("agent_traces")} IN ('wrun_01M0CSAEW96BH2W9185XZPRPKH', 'sess\\'evil')`)
		expect.soft(Str.split(`${sessionKey("agent_traces")} IN (`)(sql).length - 1).toBe(2)
	}
	{
		// repeats the org predicate on every level that reads a table
		const { sql } = compileUnsafe(aiSessionDetailsQuery(listOpts), listParams)

		// Four: the fan-out, its trace_index seek, and both reads of the AI index
		// (one for the id set, one for the key). A subquery contributes nothing to
		// the outer query's scope.
		expect.soft(orgPredicateCount(sql)).toBe(4)
	}
	{
		// keys a trace with no session id on the trace itself
		const { sql } = compileUnsafe(aiSessionDetailsQuery(listOpts), listParams)

		// One session per sessionless trace, resolved on the per-trace level: a
		// span of a session-bearing trace carries no session id of its own either.
		expect.soft(sql).toContain("max(ai_trace_index.SessionId) AS rawSessionId")
		expect.soft(sql).toContain("GROUP BY sessionId")
		// The guard that used to drop them. The key is never empty now, and a
		// blank one would have swallowed every such trace into one session.
		expect.soft(sql).not.toContain("WHERE sessionId != ''")
	}

	// refuses an empty page rather than compiling `IN ()`
	// Not a failure the caller recovers from: `IN ()` is not SQL, and a caller
	// holding an empty page has nothing to detail.
	expect(() => aiSessionDetailsQuery({ sessionIds: [] })).toThrow(QueryBuilderDefect)
	expect(() => aiSessionDetailsQuery({ sessionIds: [] })).toThrow(/needs the page's session ids/)
})

describe("aiSessionDetailsSlices", () => {
	it("reads a sparse page's extent as one slice per day it touches", () => {
		const slices = aiSessionDetailsSlices("2026-08-18 12:00:00", "2026-08-21 06:00:00")
		expect(Arr.map(slices, (slice) => slice.spansStart)).toEqual([
			"2026-08-18 11:00:00.000000000",
			"2026-08-19 00:00:00.000000000",
			"2026-08-20 00:00:00.000000000",
			"2026-08-21 00:00:00.000000000",
		])
		expect(slices.at(-1)?.spansEnd).toBe("2026-08-21 07:00:00.000000000")
	})
})

describe("mergeAiSessionDetails", () => {
	const row = (overrides: Partial<Parameters<typeof mergeAiSessionDetails>[0][number][number]>) => ({
		sessionId: "wrun_01",
		spanCount: 3,
		errorSpanCount: 1,
		serviceNames: ["agent"],
		startTime: "2026-08-18 23:59:59.900000000",
		endTime: "2026-08-18 23:59:59.950000000",
		durationMs: 0,
		...overrides,
	})

	it("folds a session that straddles midnight into the row one read would return", () => {
		const merged = mergeAiSessionDetails([
			[row({})],
			[
				row({
					spanCount: 2,
					errorSpanCount: 0,
					serviceNames: ["gateway", "agent"],
					startTime: "2026-08-19 00:00:00.100000000",
					endTime: "2026-08-19 00:00:00.350000000",
				}),
				row({ sessionId: "trace:abc", serviceNames: ["web"] }),
			],
		])

		expect(merged).toEqual([
			{
				sessionId: "wrun_01",
				spanCount: 5,
				errorSpanCount: 1,
				serviceNames: ["agent", "gateway"],
				startTime: "2026-08-18 23:59:59.900000000",
				endTime: "2026-08-19 00:00:00.350000000",
				// The whole nanosecond difference in milliseconds, as `intDiv` takes it.
				durationMs: 450,
			},
			row({ sessionId: "trace:abc", serviceNames: ["web"] }),
		])
	})
})

describe("aiSessionFacetsQuery", () => {
	it("applies the org and window predicates once on the single index scan", () => {
		const { sql } = compileUnsafe(aiSessionFacetsQuery(), params)

		expect(orgPredicateCount(sql)).toBe(1)
		expect(Str.split(`Timestamp >= '${params.startTime}'`)(sql).length - 1).toBe(1)
		expect(Str.split(`Timestamp <= '${params.endTime}'`)(sql).length - 1).toBe(1)
	})
})

describe("aiSessionDistributionsQuery", () => {
	/** The levels, outermost first: the grouping by measure, the unnesting,
	 *  the sums, the netting, the sessions and the traces. */
	const distributionLevels = (sql: string) => {
		const [grouped, unnested = "", sums = "", netted = "", sessions = "", traces = ""] =
			Str.split("FROM (SELECT")(sql)
		return { grouped, unnested, sums, netted, sessions, traces }
	}

	it("reads ai_trace_index alone, once, org-scoped", () => {
		const compiled = compileUnsafe(aiSessionDistributionsQuery(), params)

		expect.soft(compiled.sql).toContain("FROM ai_trace_index")
		expect.soft(compiled.sql).not.toContain("FROM trace_index")
		expect.soft(compiled.sql).not.toContain("FROM traces")
		expect.soft(Str.split("FROM ai_trace_index")(compiled.sql).length - 1).toBe(1)
		expect.soft(orgPredicateCount(compiled.sql)).toBe(1)
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		expect.soft(compiled.sql).not.toContain("__PARAM_")

		// nets the reporters once over the unfiltered window, the way the page does
		const { sql } = compileUnsafe(aiSessionDistributionsQuery(), params)
		const { sums, netted, sessions, traces } = distributionLevels(sql)

		// One netting pass for all three usage measures: five grouped passes, or
		// a netting per measure, would multiply the cost of the page's slowest part.
		expect
			.soft(
				Str.split("arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(")(sql).length - 1,
			)
			.toBe(1)
		expect.soft(netted).toContain("AS netted")
		expect.soft(sums).toMatch(/AS llmCalls,/)
		expect.soft(sums).toMatch(/AS totalTokens,/)
		expect.soft(sums).toMatch(/AS cost\b/)
		expect.soft(sessions).toContain(`${sessionKey("index_traces")} AS sessionId`)
		expect.soft(sql).toContain("GROUP BY sessionId")
		// No range, sort or page: every session in the window is placed.
		expect.soft(Str.split("HAVING ")(sql).length - 1).toBe(1)
		expect
			.soft(traces)
			.toContain(
				"HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0",
			)
		expect.soft(sql).not.toContain("LIMIT")
		expect.soft(sql).not.toContain("ORDER BY")
		expect.soft(traces).toContain(`Timestamp >= '${params.startTime}'`)
		expect.soft(traces).toContain(`Timestamp <= '${params.endTime}'`)
	})
})

it("aiSessionSpansQuery", () => {
	{
		// repeats the org predicate on every level that reads a table
		const { sql } = compileUnsafe(aiSessionSpansQuery(), spanParams)

		// The spans read, its trace_index seek, and the session-id detection.
		expect.soft(orgPredicateCount(sql)).toBe(3)
	}
	{
		// substitutes and escapes the sessionId param
		const { sql } = compileUnsafe(aiSessionSpansQuery(), spanParams)
		expect
			.soft(sql)
			.toContain("SpanAttributes['maple_ai.session.id'] = 'wrun_01M0CSAEW96BH2W9185XZPRPKH'")

		const escaped = compileUnsafe(aiSessionSpansQuery(), {
			...spanParams,
			sessionId: "sess'evil",
		})
		expect.soft(escaped.sql).toContain("SpanAttributes['maple_ai.session.id'] = 'sess\\'evil'")
	}
})

describe("aiSessionWindowQuery", () => {
	const windowParams = { orgId: params.orgId, sessionId: spanParams.sessionId }

	it("guards session-id presence, and escapes the id", () => {
		const { sql } = compileUnsafe(aiSessionWindowQuery(), windowParams)
		expect(sql).toContain(
			"(mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')",
		)

		const escaped = compileUnsafe(aiSessionWindowQuery(), {
			...windowParams,
			sessionId: "sess'evil",
		})
		expect(escaped.sql).toContain("SpanAttributes['maple_ai.session.id'] = 'sess\\'evil'")
	})
})

// The `trace:` half of the pair — a session whose vendor exposes no session key,
// so its id names the trace and neither read touches `maple_ai.session.id`.

describe("aiTraceWindowQuery", () => {
	const traceWindowParams = { orgId: params.orgId, traceId: TRACE_ID }

	it("resolves the bounds from the trace id, without a time predicate", () => {
		const { sql } = compileUnsafe(aiTraceWindowQuery(), traceWindowParams)

		// The trace_index seek is what bounds this, as the mapValues bloom index
		// bounds the session-id form.
		expect.soft(sql).toContain("FROM traces")
		expect
			.soft(sql)
			.toMatch(/FROM trace_index\s+WHERE trace_index\.OrgId = 'org_1'\s+AND trace_index\.TraceId = '/)
		expect.soft(sql).toContain(`TraceId = '${TRACE_ID}'`)
		expect.soft(sql).not.toContain("SpanAttributes")
		expect.soft(sql).not.toContain("Timestamp >=")
		expect.soft(sql).not.toContain("Timestamp <=")

		// is org-scoped, and escapes the trace id
		const compiled = compileUnsafe(aiTraceWindowQuery(), traceWindowParams)
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		// The `traces` read and its trace_index seek.
		expect.soft(orgPredicateCount(compiled.sql)).toBe(2)

		// The route only ever passes 32 hex characters, but the compiled SQL is
		// where that stops being the only thing between a forged id and the query.
		const escaped = compileUnsafe(aiTraceWindowQuery(), {
			...traceWindowParams,
			traceId: "trace'evil",
		})
		expect.soft(escaped.sql).toContain("TraceId = 'trace\\'evil'")
	})
})

it("aiTraceSpansQuery", () => {
	{
		// is org-scoped on the spans read and its seek, and escapes the trace id
		const compiled = compileUnsafe(aiTraceSpansQuery(), traceParams)
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		// The spans read and its trace_index seek.
		expect.soft(orgPredicateCount(compiled.sql)).toBe(2)

		const escaped = compileUnsafe(aiTraceSpansQuery(), {
			...traceParams,
			traceId: "trace'evil",
		})
		expect.soft(escaped.sql).toContain("TraceId = 'trace\\'evil'")
	}
	{
		// decodes through the same row schema as the session form
		const compiled = compileUnsafe(aiTraceSpansQuery(), traceParams, {
			rowSchema: aiSessionSpansRowSchema,
		})

		const [row] = decodeRows(compiled, [
			{
				traceId: TRACE_ID,
				spanId: "aa11",
				parentSpanId: "",
				spanName: "chat",
				spanKind: "Client",
				serviceName: "rag-service",
				durationMs: "250",
				statusCode: "Ok",
				statusMessage: "",
				timestamp: "2026-08-19 10:33:25.825000000",
				// A sessionless vendor: the stamp is there, the session key is not.
				spanAttributes: { "maple_ai.vendor.id": "llamaindex" },
			},
		])

		expect.soft(row?.durationMs).toBe(250)
		expect.soft(row?.spanAttributes).toEqual({ "maple_ai.vendor.id": "llamaindex" })
	}
	{
		// bounds oversized attribute values in SQL while preserving valid JSON for message arrays
		const sessionSql = compileUnsafe(aiSessionSpansQuery(), spanParams).sql
		const traceSql = compileUnsafe(aiTraceSpansQuery({ traceIds: [TRACE_ID] }), params).sql
		const boundPrefix = `mapApply((k, v) -> (k, if(lengthUTF8(v) > ${AI_SPAN_ATTRIBUTE_MAX_CHARS}, `
		for (const sql of [sessionSql, traceSql]) {
			expect.soft(sql).toContain(boundPrefix)
			expect.soft(sql).toContain("JSONExtractArrayRaw(v)")
			expect.soft(sql).toContain("JSONExtractArrayRaw(v, 'messages')")
			expect.soft(sql).toContain("arrayLastIndex(")
			expect.soft(sql).toContain("lengthUTF8(m) > 7500")
			expect.soft(sql).toContain("JSONType(v, 'completion') = 'String'")
			expect.soft(sql).toContain("toJSONString(")
			expect.soft(sql).toContain(`leftUTF8(v, ${AI_SPAN_ATTRIBUTE_MAX_CHARS})`)
			expect.soft(sql).toContain("), mapFilter(")
		}
	}
})

it("aiSessionSpansQuery — scope and cursor", () => {
	{
		// keeps the agent spans alone under the ai scope, and the app's alone under app
		const ai = compileUnsafe(aiSessionSpansQuery({ scope: "ai" }), spanParams).sql
		const app = compileUnsafe(aiSessionSpansQuery({ scope: "app" }), spanParams).sql
		const all = compileUnsafe(aiSessionSpansQuery(), spanParams).sql

		expect.soft(ai).toContain("AND traces.SpanAttributes['maple_ai.vendor.id'] != ''")
		expect.soft(app).toContain("AND traces.SpanAttributes['maple_ai.vendor.id'] = ''")
		expect.soft(all).not.toContain("AND SpanAttributes['maple_ai.vendor.id']")
	}
	{
		// resumes strictly after the cursor in the page order
		const { sql } = compileUnsafe(
			aiSessionSpansQuery({ after: { timestamp: "2026-08-19 10:00:00.123456789", spanId: "aa11" } }),
			spanParams,
		)

		// Same pair, same direction as the ORDER BY — the tuple comparison
		// spelled out, since the tie-breaker only applies at an equal timestamp.
		expect
			.soft(sql)
			.toContain(
				"(traces.Timestamp > '2026-08-19 10:00:00.123456789' OR (traces.Timestamp = '2026-08-19 10:00:00.123456789' AND traces.SpanId > 'aa11'))",
			)
		expect.soft(sql).toContain("ORDER BY timestamp ASC, spanId ASC")
	}
	{
		// escapes a cursor span id carrying a quote
		const { sql } = compileUnsafe(
			aiSessionSpansQuery({ after: { timestamp: "2026-08-19 10:00:00.000000000", spanId: "a'b" } }),
			spanParams,
		)
		expect.soft(sql).toContain("SpanId > 'a\\'b'")
	}
})

describe("aiSessionSummaryQuery", () => {
	const summaryParams = { ...spanParams }

	it("is org-scoped on every level", () => {
		const { sql } = compileUnsafe(aiSessionSummaryQuery(), summaryParams)
		// The spans read, its trace_index seek, and the session-id detection.
		expect(orgPredicateCount(sql)).toBe(3)
	})
})
