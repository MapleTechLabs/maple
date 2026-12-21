import * as Policy from "@maple/domain/policy"
// SAFETY-FILE: JSON in this test is emitted by the route under test before its fields are asserted.
import { describe, expect, it } from "@effect/vitest"
import {
	AiSessionsInternalApiGroup,
	CurrentTenant,
	ApiSchemaErrors,
	ApiUnexpectedErrors,
} from "@maple/domain/http"

import { Context, Effect, Layer, Option, Array as Arr, String as Str } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import type { WarehouseServiceStubOverrides } from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { AiSessionReadService } from "@maple/backend-observability/ai-sessions/AiSessionReadService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"

import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { makeWarehouseServiceStub } from "../v2/v2-test-support"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { HttpAiSessionsInternalLive } from "./ai-sessions.http"
import { compiledQueryOf } from "@maple/query-engine/execution"

/**
 * The truncation contract of `POST /internal/ai-sessions/spans`: what the row
 * cap does, and what the byte cap does instead. Both are one-off shapes the
 * other warehouse reads have no equivalent of.
 *
 * Plus that `mapAiSpans` actually puts values on the wire, and that the facets
 * split agrees with the literals the query emits — both sides of which are
 * bare strings.
 */

class AiSessionsOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(AiSessionsInternalApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const SESSION_ID = "wrun_01KZTEST"
const TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"
const WINDOW = {
	startTime: "2026-08-19 09:00:00",
	endTime: "2026-08-19 11:00:00",
}
const SPANS_BODY = { sessionId: SESSION_ID, ...WINDOW }

const TENANT = new CurrentTenant.TenantSchema({
	orgId: "org_ai_sessions" as CurrentTenant.TenantSchema["orgId"],
	userId: "user_ai_sessions" as CurrentTenant.TenantSchema["userId"],
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

const AuthorizationStubLayer = Layer.succeed(
	CurrentTenant.SessionAuthorization,
	CurrentTenant.SessionAuthorization.of({
		bearer: (httpEffect) => Effect.provideService(httpEffect, CurrentTenant.Context, TENANT),
	}),
)

/** One warehouse row, in the wire shape `aiSessionSpansRowSchema` decodes. */
const spanRow = (index: number) => ({
	traceId: TRACE_ID,
	spanId: Str.padStart(16, "0")(index.toString(16)),
	parentSpanId: "",
	spanName: "chat",
	spanKind: "SPAN_KIND_CLIENT",
	serviceName: "agent-runner",
	durationMs: 12,
	statusCode: "Unset",
	statusMessage: "",
	timestamp: "2026-08-19 10:00:00.000000000",
	spanAttributes: { "gen_ai.operation.name": "chat", "maple_ai.session.id": SESSION_ID },
})

const makeHarness = (
	overrides: WarehouseServiceStubOverrides,
	flags: { readonly llmEvals: boolean } = { llmEvals: false },
) => {
	const routes = HttpApiBuilder.layer(AiSessionsOnlyApi).pipe(
		Layer.provide(HttpAiSessionsInternalLive),
		Layer.provide(Layer.effect(AiSessionReadService, AiSessionReadService.make)),
		Layer.provide(
			OrganizationFeatureFlagsService.fixed({ ...DISABLED_ORGANIZATION_FEATURE_FLAGS, ...flags }),
		),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provideMerge(AuthorizationStubLayer),
		Layer.provideMerge(Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub(overrides))),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)

	const post = async (path: string, body: unknown) => {
		// SAFETY: the handler's second argument is the Worker environment context,
		// and these routes read nothing out of it.
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			body: JSON.parse(text) as Record<string, unknown>,
		}
	}

	return { post, dispose }
}

it("POST /internal/ai-sessions/spans", async () => {
	// A `trace:` id is Maple's own: the vendor exposed no session key, so the
	// trace IS the session. Both reads must key on the trace id — the session
	// attribute would match nothing, and the page would report an empty session
	// for a trace that is right there.
	{
		// routes a trace-scoped id to the trace-keyed window and span reads
		const resolved = {
			startTime: "2026-08-18 09:00:00.000000000",
			endTime: "2026-08-20 11:00:00.000000000",
		}
		let windowSql: string | undefined
		let spansSql: string | undefined
		const harness = makeHarness({
			compiledQuery: (_tenant, compiled) => {
				windowSql = compiledQueryOf(compiled).sql
				return compiledQueryOf(compiled)
					.decodeRows([{ ...resolved, spanCount: "9" }])
					.pipe(Effect.orDie)
			},
			compiledQueryBounded: (_tenant, compiled) => {
				spansSql = compiledQueryOf(compiled).sql
				return compiledQueryOf(compiled)
					.decodeRows([spanRow(0), spanRow(1)])
					.pipe(Effect.orDie)
			},
		})

		try {
			const response = await harness.post("/internal/ai-sessions/spans", {
				sessionId: `trace:${TRACE_ID}`,
			})
			expect(response.status).toBe(200)
			expect(response.body.data).toHaveLength(2)
			expect(windowSql).toContain(`TraceId = '${TRACE_ID}'`)
			expect(windowSql).not.toContain("maple_ai.session.id")
			expect(spansSql).toContain(`TraceId = '${TRACE_ID}'`)
			// The projection names the key; the predicate is what must be absent.
			expect(spansSql).not.toContain("SpanAttributes['maple_ai.session.id']")
			// The bounds the window read handed back still prune the span read.
			expect(spansSql).toContain(`Timestamp >= '${resolved.startTime}'`)
			expect(spansSql).not.toContain("__PARAM_")
		} finally {
			await harness.dispose()
		}
	}

	// The prefix is not proof: the value behind it reaches a warehouse param, so
	// anything that is not a trace id must not get there. It falls through to the
	// session read, where nothing carries it — the empty answer any unknown id gets.
	{
		// does not hand a malformed trace-scoped id to the trace-keyed read
		let windowSql: string | undefined
		let spansRead = false
		const harness = makeHarness({
			compiledQuery: (_tenant, compiled) => {
				windowSql = compiledQueryOf(compiled).sql
				return compiledQueryOf(compiled)
					.decodeRows([
						{
							startTime: "1970-01-01 00:00:00.000000000",
							endTime: "1970-01-02 00:00:00.000000000",
							spanCount: "0",
						},
					])
					.pipe(Effect.orDie)
			},
			compiledQueryBounded: (_tenant, compiled) => {
				spansRead = true
				return compiledQueryOf(compiled)
					.decodeRows([spanRow(0)])
					.pipe(Effect.orDie)
			},
		})

		try {
			const response = await harness.post("/internal/ai-sessions/spans", {
				sessionId: "trace:not-a-trace-id' OR 1=1",
			})
			expect(response.status).toBe(200)
			expect(response.body).toEqual({ data: [] })
			expect(windowSql).toContain("SpanAttributes['maple_ai.session.id'] =")
			expect(windowSql).not.toContain("TraceId =")
			expect(spansRead).toBe(false)
		} finally {
			await harness.dispose()
		}
	}
})

/**
 * The list is two reads, and the handler is what holds them together: it derives
 * the fan-out's window from the page, and it re-imposes the page's order on an
 * aggregation that cannot know it. Both are invisible in either query alone.
 */
describe("POST /internal/ai-sessions/distributions", () => {
	// The measure names are string literals on both sides; a drift comes back
	// as an empty histogram behind a 200. The floor sort is pinned on `cost`:
	// its keys are not integer-like, so JS keeps their insertion order and only
	// the handler's sort puts 0.01 first.
	it("splits the measure rows into the five histograms, buckets in floor order", async () => {
		const harness = makeHarness({
			compiledQuery: (_tenant, compiled) =>
				compiledQueryOf(compiled)
					.decodeRows([
						{ measure: "durationMs", buckets: { "1000": 5, "60000": 2 }, p50: 1200, p95: 58000 },
						{ measure: "cost", buckets: { "0.1": 3, "0.01": 9 }, p50: 0.12, p95: 0.4 },
						{ measure: "llmCalls", buckets: { "1": 4 }, p50: 2, p95: 9 },
					])
					.pipe(Effect.orDie),
		})

		try {
			const response = await harness.post("/internal/ai-sessions/distributions", WINDOW)
			expect(response.status).toBe(200)
			expect(response.body.durationMs).toEqual({
				buckets: [
					{ floor: 1000, count: 5 },
					{ floor: 60000, count: 2 },
				],
				p50: 1200,
				p95: 58000,
			})
			expect(response.body.cost).toEqual({
				buckets: [
					{ floor: 0.01, count: 9 },
					{ floor: 0.1, count: 3 },
				],
				p50: 0.12,
				p95: 0.4,
			})
			expect(response.body.llmCalls).toEqual({ buckets: [{ floor: 1, count: 4 }], p50: 2, p95: 9 })
			expect(response.body.totalTokens).toEqual({ buckets: [], p50: 0, p95: 0 })
			expect(response.body.toolCalls).toEqual({ buckets: [], p50: 0, p95: 0 })
		} finally {
			await harness.dispose()
		}
	})
})

describe("POST /internal/ai-sessions/list", () => {
	const LIST_BODY = { ...WINDOW, limit: 3 }

	/** A page row in the wire shape the index read decodes: everything the
	 *  list row shows, measured over the session's agent spans. */
	const pageRow = (sessionId: string, agentStart: string, agentEnd: string) => ({
		sessionId,
		vendorId: "eve",
		vendorVersion: "1",
		agentStart,
		agentEnd,
		traceCount: "2",
		spanCount: "7",
		serviceNames: ["agent-runner"],
		models: ["claude-sonnet-5"],
		// Deliberately not `agentNames[0]`: the query resolves the heading name in
		// span order, the set is unordered, and the route must carry the former.
		agentNames: ["web-fetcher", "slack-agent"],
		firstAgentName: "slack-agent",
		llmCalls: "4",
		toolCalls: "2",
		errorAgentSpans: "1",
		toolErrors: 1,
		turnErrors: 0,
		totalTokens: 18_400,
		inputTokens: 12_000,
		cacheReadTokens: 4_000,
		cacheWriteTokens: 0,
		outputTokens: 2_000,
		reasoningTokens: 400,
		cost: 0.12,
		agentDurationMs: "600000",
	})

	const PAGE = [
		pageRow("wrun_beta", "2026-08-19 10:20:00.000000000", "2026-08-19 10:30:00.000000000"),
		pageRow("wrun_alpha", "2026-08-19 10:05:00.000000000", "2026-08-19 10:40:00.000000000"),
		pageRow(`trace:${TRACE_ID}`, "2026-08-19 09:50:00.000000000", "2026-08-19 10:00:00.000000000"),
	]

	it("ranks the page over the caller's window, then reads its rows over the page's extent, never touching the spans", async () => {
		{
			const reads: Array<{ context: string | undefined; sql: string }> = []
			const harness = makeHarness({
				compiledQuery: (_tenant, compiled, options) => {
					reads.push({ context: options?.context, sql: compiledQueryOf(compiled).sql })
					return compiledQueryOf(compiled).decodeRows(PAGE).pipe(Effect.orDie)
				},
			})

			try {
				const response = await harness.post("/internal/ai-sessions/list", LIST_BODY)
				expect(response.status).toBe(200)
				// The fan-out over `traces` is seconds on a cold partition,
				// which is why it is the client's second request (`/details`) and not
				// part of this one.
				expect(Arr.map(reads, (read) => read.context)).toEqual(["aiSessionsRank", "aiSessionsPage"])
				const [rank, page] = Arr.map(reads, (read) => read.sql)
				for (const sql of [rank, page]) {
					expect(sql).toContain("FROM ai_trace_index")
					expect(sql).not.toContain("FROM traces")
					expect(sql).not.toContain("__PARAM_")
				}
				expect(rank).toContain(`Timestamp <= '${WINDOW.endTime}'`)
				expect(rank).toContain("LIMIT 3")
				// The rows: the ranked sessions, between the earliest start and the
				// latest end among them.
				expect(page).toContain("IN ('wrun_beta', 'wrun_alpha', 'trace:")
				expect(page).toContain("Timestamp >= '2026-08-19 09:50:00.000000000'")
				expect(page).toContain("Timestamp <= '2026-08-19 10:40:00.000000000'")
				expect(page).toContain(`Timestamp <= '${WINDOW.endTime}'`)
				expect(page).not.toContain("LIMIT")
			} finally {
				await harness.dispose()
			}
		}
		{
			// carries the index's row through in the page's order, its agent-span extent as the bounds
			const harness = makeHarness({
				compiledQuery: (_tenant, compiled) =>
					compiledQueryOf(compiled).decodeRows(PAGE).pipe(Effect.orDie),
			})

			try {
				const response = await harness.post("/internal/ai-sessions/list", LIST_BODY)
				expect(response.status).toBe(200)
				const data = response.body.data as ReadonlyArray<Record<string, unknown>>
				// The page's order is the order that was paged; re-sorting here would
				// let a row jump between pages on a scroll.
				expect(Arr.map(data, (r) => r.sessionId)).toEqual([
					"wrun_beta",
					"wrun_alpha",
					`trace:${TRACE_ID}`,
				])
				expect(data[0]).toMatchObject({
					vendorId: "eve",
					vendorVersion: "1",
					traceCount: 2,
					// Agent spans and their services until the details replace them.
					spanCount: 7,
					serviceNames: ["agent-runner"],
					// The failed agent spans, under the row's all-span name; the split
					// beside it is the page's.
					errorSpanCount: 1,
					toolErrorCount: 1,
					turnErrorCount: 0,
					models: ["claude-sonnet-5"],
					agentNames: ["web-fetcher", "slack-agent"],
					firstAgentName: "slack-agent",
					llmCalls: 4,
					toolCalls: 2,
					totalTokens: 18_400,
					inputTokens: 12_000,
					cacheReadTokens: 4_000,
					cacheWriteTokens: 0,
					outputTokens: 2_000,
					reasoningTokens: 400,
					cost: 0.12,
					startTime: "2026-08-19 10:20:00.000000000",
					endTime: "2026-08-19 10:30:00.000000000",
					durationMs: 600_000,
				})
				expect(data[0]).not.toHaveProperty("errorAgentSpans")
				expect(data[0]).not.toHaveProperty("agentStart")
				// Every ranked session is a row now, and `ranked` stays the paging
				// contract the client sums its next offset from.
				expect(response.body.ranked).toBe(3)
			} finally {
				await harness.dispose()
			}
		}
	})
})

describe("POST /internal/ai-sessions/details", () => {
	/** The page's extent as the client hands it back: its rows' earliest start
	 *  and latest end, verbatim. */
	const DETAILS_BODY = {
		startTime: "2026-08-19 09:50:00.000000000",
		endTime: "2026-08-19 10:40:00.000000000",
		sessionIds: ["wrun_beta", "wrun_alpha", `trace:${TRACE_ID}`],
		vendorIds: ["eve"],
	}

	/** A details row, in the wire shape the fan-out's SELECT decodes. */
	const detailsRow = (sessionId: string) => ({
		sessionId,
		spanCount: "12",
		errorSpanCount: "2",
		serviceNames: ["agent-runner", "web-service"],
		startTime: "2026-08-19 10:19:59.950000000",
		endTime: "2026-08-19 10:45:00.000000000",
		durationMs: "1500050",
	})

	it("fans out over the page's own extent, padded, and its ids under the page's filters", async () => {
		const detailsSql: Array<string> = []
		const harness = makeHarness({
			compiledQuery: (_tenant, compiled, options) => {
				expect(options?.context).toBe("aiSessionsDetails")
				detailsSql.push(compiledQueryOf(compiled).sql)
				return compiledQueryOf(compiled)
					.decodeRows(Arr.map(DETAILS_BODY.sessionIds, detailsRow))
					.pipe(Effect.orDie)
			},
		})

		try {
			const response = await harness.post("/internal/ai-sessions/details", DETAILS_BODY)
			expect(response.status).toBe(200)
			// The fan-out reads `traces` over the page's extent, padded
			// by an hour — the caller's window would be a week of partitions on
			// the page the UI offers — as one read, because the padded extent lies
			// inside one day; both `ai_trace_index` reads take the page's bounds.
			expect(detailsSql).toHaveLength(1)
			const sql = Option.getOrThrow(Arr.head(detailsSql))
			expect(sql).toContain("FROM traces")
			expect(sql).toContain(
				"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT",
			)
			expect(sql).toContain("Timestamp >= '2026-08-19 08:50:00.000000000'")
			expect(sql).toContain("Timestamp <= '2026-08-19 11:40:00.000000000'")
			expect(sql).not.toContain("INTERVAL")
			expect(Str.split("Timestamp >= '2026-08-19 09:50:00.000000000'")(sql)).toHaveLength(3)
			// Exactly the page's ids, and the page's counted filters, so a trace
			// resolves to the session it was ranked into.
			for (const sessionId of DETAILS_BODY.sessionIds) expect(sql).toContain(`'${sessionId}'`)
			expect(sql).toContain("countIf(ai_trace_index.VendorId IN ('eve')) > 0")
			expect(sql).not.toContain("__PARAM_")
			// The rows as the fan-out returned them; the client merges by id.
			expect(response.body).toEqual({
				data: Arr.map(DETAILS_BODY.sessionIds, (sessionId) => ({
					sessionId,
					spanCount: 12,
					errorSpanCount: 2,
					serviceNames: ["agent-runner", "web-service"],
					startTime: "2026-08-19 10:19:59.950000000",
					endTime: "2026-08-19 10:45:00.000000000",
					durationMs: 1_500_050,
				})),
			})
		} finally {
			await harness.dispose()
		}
	})
})

describe("POST /internal/ai-sessions/list evaluation filter", () => {
	const EVALUATION = { name: "context_window", verdict: "fail" }

	it("matches sessions by the evaluator's latest verdict, by session id and by trace", async () => {
		{
			let sql = ""
			const harness = makeHarness(
				{
					compiledQuery: (_tenant, compiled) => {
						sql = compiledQueryOf(compiled).sql
						return Effect.succeed([])
					},
				},
				{ llmEvals: true },
			)

			try {
				const response = await harness.post("/internal/ai-sessions/list", {
					...WINDOW,
					evaluation: EVALUATION,
				})
				expect(response.status).toBe(200)
				expect(sql).toContain("FROM ai_evaluations")
				expect(sql).toContain("'context_window'")
				expect(sql).toContain("sessionId IN (SELECT")
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses the filter outside the llmEvals rollout without reading the warehouse
			let reads = 0
			const harness = makeHarness({
				compiledQuery: () => {
					reads += 1
					return Effect.succeed([])
				},
			})

			try {
				const refused = await harness.post("/internal/ai-sessions/list", {
					...WINDOW,
					evaluation: EVALUATION,
				})
				expect(refused.status).toBe(403)
				expect(refused.body._tag).toBe("@maple/http/ai-evaluations/LlmEvalsDisabledError")
				expect(reads).toBe(0)
				// The list itself still answers without the filter.
				expect((await harness.post("/internal/ai-sessions/list", WINDOW)).status).toBe(200)
			} finally {
				await harness.dispose()
			}
		}
	})
})

describe("POST /internal/ai-sessions/spans — pages and scopes", () => {
	const captureSpansSql = () => {
		let sql: string | undefined
		const harness = makeHarness({
			compiledQueryBounded: (_tenant, compiled) => {
				sql = compiledQueryOf(compiled).sql
				return compiledQueryOf(compiled)
					.decodeRows([spanRow(0)])
					.pipe(Effect.orDie)
			},
		})
		return { harness, sql: () => sql }
	}

	it("resumes after the cursor, on the agent spans alone", async () => {
		{
			const { harness, sql } = captureSpansSql()
			try {
				const after = { timestamp: "2026-08-19 10:00:00.000000000", spanId: "00000000000007cf" }
				const response = await harness.post("/internal/ai-sessions/spans", {
					...SPANS_BODY,
					scope: "ai",
					after,
					limit: 500,
				})
				expect(response.status).toBe(200)
				expect(sql()).toContain("SpanAttributes['maple_ai.vendor.id'] != ''")
				expect(sql()).toContain(
					`(traces.Timestamp > '${after.timestamp}' OR (traces.Timestamp = '${after.timestamp}' AND traces.SpanId > '${after.spanId}'))`,
				)
				expect(sql()).toContain("LIMIT 501")
			} finally {
				await harness.dispose()
			}
		}
		{
			// reads a turn's app spans by its traces, skipping session detection
			const { harness, sql } = captureSpansSql()
			try {
				const other = "0123456789abcdef0123456789abcdef"
				const response = await harness.post("/internal/ai-sessions/spans", {
					...SPANS_BODY,
					scope: "app",
					traceIds: [TRACE_ID, other],
				})
				expect(response.status).toBe(200)
				expect(sql()).toContain(`trace_index.TraceId IN ('${TRACE_ID}', '${other}')`)
				expect(sql()).toContain("SpanAttributes['maple_ai.vendor.id'] = ''")
				// The spans read alone: no session-detection read over `traces`.
				const spansSql = sql()
				expect(
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(spansSql),
							(spansSql) => Str.split("FROM traces")(spansSql).length,
						),
					),
				).toBe(2)
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses a trace-pinned read with no window to bound it
			const { harness } = captureSpansSql()
			try {
				const response = await harness.post("/internal/ai-sessions/spans", {
					sessionId: SESSION_ID,
					traceIds: [TRACE_ID],
				})
				expect(response.status).toBe(400)
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses a trace id that is not one
			const { harness } = captureSpansSql()
			try {
				const response = await harness.post("/internal/ai-sessions/spans", {
					...SPANS_BODY,
					traceIds: ["not-a-trace-id' OR 1=1"],
				})
				expect(response.status).toBe(400)
			} finally {
				await harness.dispose()
			}
		}
	})
})

describe("POST /internal/ai-sessions/summary", () => {
	/** One turn row, in the wire shape `aiSessionSummaryRowSchema` decodes. */
	const turnRow = (overrides: Record<string, unknown>) => ({
		turnKey: "turn_0",
		conversationId: "turn_0",
		traceIds: [TRACE_ID],
		startTime: "2026-08-19 10:00:00.000000000",
		endTime: "2026-08-19 10:00:10.000000000",
		durationMs: "10000",
		spanCount: "40",
		aiSpanCount: "6",
		llmCalls: "3",
		toolCalls: "2",
		errorSpanCount: "0",
		inputTokens: "0",
		outputTokens: "0",
		cacheReadTokens: "0",
		costReporters: "0",
		cost: "0",
		models: ["gpt-5"],
		agentNames: ["slack-agent"],
		...overrides,
	})

	/** The session's own row, in the wire shape `aiSessionTotalsRowSchema` decodes. */
	const totalsRow = (overrides: Record<string, unknown>) => {
		const {
			turnKey: _turnKey,
			conversationId: _conversationId,
			traceIds: _traceIds,
			...measures
		} = turnRow({})
		return { traceCount: "1", ...measures, ...overrides }
	}

	/** Two reads: the turn rows under `GROUP BY`, the session's row without. */
	const summaryHarness = (
		rows: ReadonlyArray<Record<string, unknown>>,
		totals: ReadonlyArray<Record<string, unknown>>,
	) => {
		const sqls: string[] = []
		const harness = makeHarness({
			compiledQuery: (_tenant, compiled) => {
				const sql = compiledQueryOf(compiled).sql
				sqls.push(sql)
				return compiledQueryOf(compiled)
					.decodeRows(Str.includes("GROUP BY turnKey")(sql) ? rows : totals)
					.pipe(Effect.orDie)
			},
		})
		return { harness, sqls }
	}

	it("answers an unknown session with empty totals and no bounds", async () => {
		// An aggregate over no rows is still one row, with a zero count.
		const { harness } = summaryHarness([], [totalsRow({ spanCount: "0", traceCount: "0" })])
		try {
			const response = await harness.post("/internal/ai-sessions/summary", SPANS_BODY)
			expect(response.status).toBe(200)
			expect(response.body).toMatchObject({ spanCount: 0, turns: [], tokenReporting: "none" })
			expect(response.body).not.toHaveProperty("startTime")
		} finally {
			await harness.dispose()
		}
	})
})
