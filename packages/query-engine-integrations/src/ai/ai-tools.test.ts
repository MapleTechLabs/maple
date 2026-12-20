import { describe, expect, it } from "vitest"
import { Array as Arr, Effect, String as Str } from "effect"
import { compileUnionUnsafe, compileUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	aiToolDescriptionQuery,
	aiToolDescriptionRowSchema,
	aiToolErrorBreakdownQuery,
	aiToolErrorBreakdownRowSchema,
	aiToolErrorOccurrencesQuery,
	aiToolErrorOccurrencesRowSchema,
	aiToolErrorPayload,
	aiToolErrorPayloadSlice,
	aiToolErrorPayloadsQuery,
	aiToolErrorPayloadsRowSchema,
	aiToolErrorSessionsQuery,
	aiToolErrorSessionsRowSchema,
	aiToolErrorVariantsQuery,
	aiToolErrorVariantsRowSchema,
	aiToolErrorsQuery,
	aiToolErrorsRowSchema,
	aiToolsBreakdownsQuery,
	aiToolsSeriesQuery,
	aiToolsTotalsQuery,
	AI_TOOL_ERROR_ATTRIBUTE_MAX,
	type AiToolErrorCallKey,
} from "./ai-tools"

import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-08-18 00:00:00",
	endTime: "2026-08-19 23:59:59",
	bucketSeconds: 300,
}

/** The totals read is the only one that sees a second window. */
const totalsParams = {
	...params,
	prevStartTime: "2026-08-16 00:00:01",
	prevEndTime: "2026-08-18 00:00:00",
}

/** The description read takes no opts at all — a description is the tool's and
 *  not the selection's — so it is the one read here that names the tool by
 *  param. Every other tool read takes it in the opts, like every other filter. */
const descriptionParams = { ...params, toolName: "search_traces" }

/** The detail page's selection: one tool, everything else the toolbar's. */
const errorSelection = { tool: "search_traces" } as const

/** The two-step model attribution, as it compiles — the parent model call's
 *  model, else the trace's. A tool row never carries one itself. */
const MODEL_EXPR =
	"if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel)"

/** The sessions list's key, resolved per trace — the same expression
 *  `aiSessionPageQuery` groups on, so a row here links to a row there. */
const SESSION_KEY =
	"if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId)"

const decodeRows = <T>(compiled: CompiledQuery<T>, rows: ReadonlyArray<Record<string, unknown>>) =>
	Effect.runSync(compiled.decodeRows(rows))

/** `OrgId = 'x'` on every level that reads a table — a subquery contributes
 *  nothing to the outer query's scope. */
const orgPredicateCount = (sql: string) => Str.split("OrgId = 'org_1'")(sql).length - 1

it("tool call population", () => {
	{
		// attributes a tool call's model to its parent span, then to its trace
		// A tool picked and no model: the chart compares the models that tool ran
		// under, which is the read the two-step attribution exists for.
		const { sql } = compileUnsafe(aiToolsSeriesQuery({ tool: "search_traces" }), params)

		// Step one: the index rows that DO carry a model, joined on the tool
		// span's parent. Left, because a tool span under a workflow node has no
		// model-bearing parent and must still be counted.
		expect
			.soft(sql)
			.toContain(
				"LEFT JOIN (SELECT\n          ai_trace_index.TraceId AS TraceId,\n          ai_trace_index.SpanId AS SpanId,\n          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel",
			)
		// One parent row per span, whatever models it was indexed under — a second
		// row would double the tool call the join matches.
		expect.soft(sql).toContain("GROUP BY TraceId, SpanId) AS parent")
		expect
			.soft(sql)
			.toContain(
				"ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)",
			)
		// Step two: the trace's own model. Inner, because every tool call of the
		// window belongs to a trace of the window.
		expect.soft(sql).toContain("anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- inner join, every tool call belongs to a trace of the window
		expect.soft(sql).toContain("INNER JOIN")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- model attribution, parent model before the trace's own
		expect.soft(sql).toContain(`${MODEL_EXPR} AS modelName`)
	}
	{
		// resolves the session per trace, with the sessions list's own key
		const { sql } = compileUnsafe(aiToolsSeriesQuery(), params)

		// `max(SessionId)` per trace, because the id sits on the turn-owning span
		// and every other row of the trace reads ''. Keyed per tool ROW instead,
		// nearly every tool call would become its own `trace:` session.
		expect.soft(sql).toContain("max(ai_trace_index.SessionId) AS rawSessionId")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the sessions list's own key, per trace
		expect.soft(sql).toContain(`${SESSION_KEY} AS sessionKey`)
		expect.soft(sql).toContain("uniqExact(tool_calls.sessionKey) AS sessions")
	}

	// scopes every level that reads the table to the org
	// Two reads of `ai_trace_index` per aggregation level without a model
	// filter: the tool calls and the trace facts. A model filter adds the
	// parent-model level, and the series a second copy for its top-N ranking.
	expect.soft(orgPredicateCount(compileUnsafe(aiToolsBreakdownsQuery(), params).sql)).toBe(2)
	expect
		.soft(orgPredicateCount(compileUnsafe(aiToolsBreakdownsQuery({ model: "gpt-5" }), params).sql))
		.toBe(3)
	expect.soft(compileUnsafe(aiToolsBreakdownsQuery(), params).tenantScope).toBe("single-tenant")
	expect.soft(compileUnionUnsafe(aiToolsTotalsQuery(), totalsParams).tenantScope).toBe("single-tenant")
	for (const compiled of [
		compileUnsafe(aiToolErrorsQuery(errorSelection), params),
		compileUnsafe(aiToolErrorSessionsQuery(errorSelection), params),
		compileUnsafe(aiToolErrorOccurrencesQuery(errorSelection), params),
	]) {
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		expect.soft(compiled.sql).toContain("OrgId = 'org_1'")
	}
	{
		// searches tool names as a substring, with the needle's wildcards escaped
		const { sql } = compileUnsafe(aiToolsSeriesQuery({ search: "search_" }), params)

		// A substring, not a prefix — the toolbar is a search box. `_` is a
		// single-character LIKE wildcard, so an unescaped needle would match
		// `searchX` and every reader would call that a bug.
		// Doubled in the SQL because the literal encoder escapes the backslash —
		// the same shape the errors namespace-prefix filter emits.
		expect.soft(sql).toContain("ai_trace_index.ToolName ILIKE '%search\\\\_%'")
	}
	{
		// re-scopes every read, and the series' own ranking subquery
		const scoped = { search: "run", failingOnly: true }
		const series = compileUnsafe(aiToolsSeriesQuery(scoped), params).sql
		// Twice in the series: once for the points, once for the top-N ranking —
		// otherwise the legend ranks a population the chart is not drawing.
		expect.soft(Str.split("ILIKE '%run%'")(series).length - 1).toBe(2)
		expect.soft(Str.split("IsError = 1")(series).length - 1).toBe(2)

		for (const sql of [
			compileUnionUnsafe(aiToolsTotalsQuery(scoped), totalsParams).sql,
			compileUnsafe(aiToolsBreakdownsQuery(scoped), params).sql,
		]) {
			expect.soft(sql).toContain("ILIKE '%run%'")
			expect.soft(sql).toContain("IsError = 1")
		}
	}
})

describe("the tool detail reads", () => {
	/** A fingerprint past 2^53, which is why every read carries it as a string. */
	const FINGERPRINT = "12345678901234567890"
	const group = { ...errorSelection, fingerprint: FINGERPRINT } as const

	it("decodes each read through its declared row schema", () => {
		const errors = compileUnsafe(aiToolErrorsQuery(errorSelection), params, {
			rowSchema: aiToolErrorsRowSchema,
		})
		expect(
			decodeRows(errors, [
				{
					fingerprint: FINGERPRINT,
					errorType: "tool_error",
					message: '{"result":"Invalid tool input: Missing key\\n  at [\\"claim\\"]"}',
					calls: 4,
					sessions: 2,
					variants: 1,
					firstSeen: "2026-08-18 00:00:00",
					lastSeen: "2026-08-18 01:00:00",
					callsSince: "281",
					// Quoted on a gateway that refuses the 64-bit setting, which is
					// why every count here is `CHNumber` and not `Schema.Number`.
					trend: { "2026-08-18T00:00:00.000Z": "3", "2026-08-18T00:05:00.000Z": 1 },
				},
			])[0],
		).toMatchObject({
			calls: 4,
			callsSince: 281,
			trend: { "2026-08-18T00:00:00.000Z": 3, "2026-08-18T00:05:00.000Z": 1 },
		})

		const sessions = compileUnsafe(aiToolErrorSessionsQuery(group), params, {
			rowSchema: aiToolErrorSessionsRowSchema,
		})
		expect(
			decodeRows(sessions, [
				{
					sessionId: "s1",
					vendorId: "eve",
					agentName: "agent",
					service: "maple-investigations",
					hits: "7",
					lastSeen: "2026-08-18 01:00:00",
				},
			])[0],
		).toMatchObject({ hits: 7 })

		const variants = compileUnsafe(aiToolErrorVariantsQuery(group), params, {
			rowSchema: aiToolErrorVariantsRowSchema,
		})
		expect(
			decodeRows(variants, [{ message: "at [0]", calls: "4", lastSeen: "2026-08-18 01:00:00" }])[0],
		).toMatchObject({ calls: 4 })

		const breakdown = compileUnsafe(aiToolErrorBreakdownQuery(group), params, {
			rowSchema: aiToolErrorBreakdownRowSchema,
		})
		expect(decodeRows(breakdown, [{ model: "gpt-5", service: "agent", calls: "8" }])[0]).toMatchObject({
			calls: 8,
		})

		const occurrences = compileUnsafe(aiToolErrorOccurrencesQuery(group), params, {
			rowSchema: aiToolErrorOccurrencesRowSchema,
		})
		expect(
			decodeRows(occurrences, [
				{
					timestamp: "2026-08-18 01:00:00",
					traceId: "t1",
					spanId: "s1",
					sessionId: "sess",
					vendorId: "eve",
					agentName: "agent",
					model: "gpt-5",
					service: "agent",
					errorType: "TimeoutError",
					message: "timed out",
					durationNs: "1500000",
				},
			])[0],
		).toMatchObject({ durationNs: 1_500_000 })
	})
})

describe("aiToolErrorPayloadsQuery", () => {
	const calls: Arr.NonEmptyReadonlyArray<AiToolErrorCallKey> = [
		{ timestamp: "2026-08-18 04:00:00.000000000", traceId: "t2", spanId: "s2" },
		{ timestamp: "2026-08-18 01:00:00.000000000", traceId: "t1", spanId: "s1" },
	]
	const compiled = compileUnsafe(
		aiToolErrorPayloadsQuery(calls),
		{ orgId: OrgId.make("org_1"), ...aiToolErrorPayloadSlice(calls) },
		{ rowSchema: aiToolErrorPayloadsRowSchema },
	)

	it("seeks the named spans and nothing else", () => {
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		// The occurrences the modal already has name both the trace_index seek and
		// the span tuples, so the read cannot widen with the window the reader picked.
		expect.soft(compiled.sql).toContain("FROM traces")
		expect
			.soft(compiled.sql)
			.toContain(
				"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT",
			)
		expect
			.soft(compiled.sql)
			.toMatch(
				/FROM trace_index\s+WHERE trace_index\.OrgId = 'org_1'\s+AND trace_index\.TraceId IN \('t2', 't1'\)\s+AND trace_index\.Bucket >= toStartOfFiveMinutes\(toDateTime64\(/,
			)
		expect
			.soft(compiled.sql)
			.toContain("(traces.TraceId, traces.SpanId) IN (tuple('t2', 's2'), tuple('t1', 's1'))")
		// The seek is the only subquery, and it reads literals.
		expect.soft(Str.split("IN (SELECT")(compiled.sql).length - 1).toBe(1)

		// bounds the read by the occurrences' own extent, unpadded
		// The index copies `Timestamp` from the span verbatim, so a call is inside
		// its own bounds by construction and a pad would only buy partitions.
		expect.soft(aiToolErrorPayloadSlice(calls)).toEqual({
			sliceStart: "2026-08-18 01:00:00.000000000",
			sliceEnd: "2026-08-18 04:00:00.000000000",
		})
		expect.soft(compiled.sql).toContain("Timestamp >= '2026-08-18 01:00:00.000000000'")
		expect.soft(compiled.sql).toContain("Timestamp <= '2026-08-18 04:00:00.000000000'")
		// Never the caller's window, which is what the old shape read over.
		expect.soft(compiled.sql).not.toContain("2026-08-19 23:59:59")

		// reads the attributes the session page decodes, not a payload of its own
		// Which attribute holds the arguments is the integrations' call, so the
		// read hands back the same projection the session span read does.
		expect.soft(compiled.sql).toContain("mapFilter((k, v) ->")
		expect.soft(compiled.sql).toContain("'input.value'")
		expect.soft(compiled.sql).toContain("'tool.parameters'")
		expect.soft(compiled.sql).not.toContain("coalesce(")

		// cuts every value in SQL and reports the true size of the ones it cut
		expect
			.soft(compiled.sql)
			.toContain(`mapApply((k, v) -> (k, leftUTF8(v, ${AI_TOOL_ERROR_ATTRIBUTE_MAX})), mapFilter(`)
		expect
			.soft(compiled.sql)
			.toContain(
				`mapApply((k, v) -> (k, length(v)), mapFilter((k, v) -> lengthUTF8(v) > ${AI_TOOL_ERROR_ATTRIBUTE_MAX}, mapFilter(`,
			)
		expect
			.soft(
				decodeRows(compiled, [
					{
						traceId: "t1",
						spanId: "s1",
						statusCode: "Error",
						spanAttributes: { "input.value": "{}" },
						// UInt64 arrives quoted under FORMAT JSON.
						cutAttributeBytes: { "output.value": "40000" },
					},
				])[0]?.cutAttributeBytes,
			)
			.toEqual({ "output.value": 40_000 })
	})
})

describe("aiToolErrorPayload", () => {
	const payload = (
		spanAttributes: Record<string, string>,
		cutAttributeBytes: Record<string, number> = {},
	) =>
		aiToolErrorPayload({
			traceId: "t1",
			spanId: "s1",
			statusCode: "Error",
			spanAttributes,
			cutAttributeBytes,
		})

	// LlamaIndex `get_weather`: with the GenAI dual-write on (`verify-li-sem1-1`)
	// the arguments slot holds the schema, with it off (`verify-li-sem0-1`) it is
	// empty, and `input.value` has the call either way.
	const WEATHER_SCHEMA =
		'{"properties": {"city": {"title": "City", "type": "string"}, "unit": {"title": "Unit", "type": "string"}}, "required": ["city", "unit"], "type": "object"}'
	const WEATHER_OUTPUT =
		'{"blocks":[{"text":"Weather in Berlin: 18 degrees celsius, light rain."}],"tool_name":"get_weather","raw_input":{"args":[],"kwargs":{"city":"Berlin","unit":"celsius"}},"raw_output":"Weather in Berlin: 18 degrees celsius, light rain.","is_error":false}'
	const getWeather = (dualWrite: Record<string, string>) => ({
		"maple_ai.vendor.id": "llamaindex",
		"openinference.span.kind": "TOOL",
		"tool.name": "get_weather",
		"tool.parameters": WEATHER_SCHEMA,
		"input.value": '{"kwargs": {"city": "Berlin", "unit": "celsius"}}',
		"output.value": WEATHER_OUTPUT,
		...dualWrite,
	})

	it("reads a LlamaIndex tool's input whether or not the dual-write ran", () => {
		const withDualWrite = payload(
			getWeather({
				"gen_ai.tool.call.arguments": WEATHER_SCHEMA,
				"gen_ai.tool.call.result": WEATHER_OUTPUT,
			}),
		)
		const without = payload(getWeather({}))
		// Re-serialised from the decoded value, as the session page renders it.
		const args = '{"kwargs":{"city":"Berlin","unit":"celsius"}}'
		expect(withDualWrite.arguments).toBe(args)
		expect(without.arguments).toBe(args)
		expect(without.result).toBe(WEATHER_OUTPUT)
	})
})

describe("aiToolDescriptionQuery", () => {
	const compiled = compileUnsafe(aiToolDescriptionQuery(), descriptionParams, {
		rowSchema: aiToolDescriptionRowSchema,
	})

	it("answers off the index, from the tool's own rows and keeps the latest description a call actually stamped", () => {
		expect.soft(compiled.tenantScope).toBe("single-tenant")
		// One level, one table. This read ranked a hundred calls and then seeked
		// the span table for each, and it was what the page waited on.
		expect.soft(orgPredicateCount(compiled.sql)).toBe(1)
		expect.soft(compiled.sql).not.toContain("FROM traces")
		expect.soft(compiled.sql).toContain("FROM ai_trace_index")
		expect.soft(compiled.sql).toContain("IsToolCall = 1")
		expect.soft(compiled.sql).toContain("ToolName = 'search_traces'")

		expect
			.soft(compiled.sql)
			.toContain("argMax(ai_trace_index.ToolDescription, ai_trace_index.Timestamp) AS description")
		// A call whose framework sends no description reads '' — without this the
		// `argMax` would answer '' for a tool whose most recent call is one.
		expect.soft(compiled.sql).toContain("ToolDescription != ''")
		expect
			.soft(decodeRows(compiled, [{ description: "Search traces." }]))
			.toEqual([{ description: "Search traces." }])
	})
})
