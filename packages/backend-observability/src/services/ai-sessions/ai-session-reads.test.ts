import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { GetAiSessionSpansRequest, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { TinybirdDateTime } from "@maple/domain/query-engine"
import {
	WarehouseResponseLimitError,
	compiledQueryOf,
	type CompiledQueryInput,
} from "@maple/query-engine/execution"
import * as Integrations from "@maple/query-engine-integrations"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { lastUserMessageText, spanMessages } from "@maple/agent-sessions"
import { readAiSessionSpans } from "./ai-session-reads"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_ai_session_reads"),
	userId: Schema.decodeSync(UserId)("user_ai_session_reads"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const START = Schema.decodeSync(TinybirdDateTime)("2026-11-25 10:00:00")
const END = Schema.decodeSync(TinybirdDateTime)("2026-11-25 11:00:00")

const spanRow = (index: number, attributes: Record<string, string> = {}) => ({
	traceId: TRACE_ID,
	spanId: `span-${Str.padStart(4, "0")(String(index))}`,
	parentSpanId: "",
	spanName: "chat gpt-5",
	spanKind: "Client",
	serviceName: "agent",
	durationMs: 120,
	statusCode: "Ok",
	statusMessage: "",
	timestamp: `2026-11-25 10:${Str.padStart(2, "0")(String(Math.floor(index / 60)))}:${Str.padStart(2, "0")(String(index % 60))}.000000000`,
	spanAttributes: {
		"maple_ai.vendor.id": "maple",
		"gen_ai.operation.name": "chat",
		"gen_ai.input.messages": '[{"role":"user","content":"hello"}]',
		...attributes,
	},
})

const limitOf = (sql: string): number => {
	const match = /\bLIMIT\s+(\d+)\b/i.exec(sql)
	return match?.[1] === undefined ? 0 : Number(match[1])
}

type Rows = ReadonlyArray<Record<string, unknown>>

const layerWith = (
	onQuery: (sql: string, context: string | undefined) => Effect.Effect<Rows, WarehouseResponseLimitError>,
) => {
	const queries: Array<{
		readonly sql: string
		readonly context: string | undefined
		readonly limit: number
	}> = []
	const warehouse = makeWarehouseServiceStub({
		// SAFETY: tests supply plain compiled queries and decode through the compiled row schema.
		compiledQueryBounded: ((
			_tenant: unknown,
			compiled: CompiledQueryInput<unknown>,
			options: { readonly context?: string },
		) => {
			const query = compiledQueryOf(compiled)
			queries.push({ sql: query.sql, context: options?.context, limit: limitOf(query.sql) })
			return onQuery(query.sql, options?.context).pipe(
				Effect.flatMap((rows) => query.decodeRows(rows).pipe(Effect.orDie)),
			)
		}) as never,
	})
	return { layer: Layer.succeed(WarehouseQueryService, warehouse), queries }
}

const byteCapError = () =>
	new WarehouseResponseLimitError({
		kind: "bytes",
		message: "Raw SQL results may contain at most 10000000 encoded bytes",
	})

describe("readAiSessionSpans", () => {
	it.effect("adaptively reduces page size when aiTracesSpans hits the 10 MB byte cap", () => {
		const maxFittingRows = 150
		const { layer, queries } = layerWith((sql, context) => {
			if (context !== "aiTracesSpans") return Effect.succeed([])
			const requested = limitOf(sql)
			if (requested > maxFittingRows) return Effect.fail(byteCapError())
			return Effect.succeed(Array.from({ length: requested }, (_, i) => spanRow(i)))
		})

		return Effect.gen(function* () {
			const response = yield* readAiSessionSpans(
				tenant,
				new GetAiSessionSpansRequest({
					sessionId: `trace:${TRACE_ID}`,
					startTime: START,
					endTime: END,
					traceIds: [TRACE_ID],
					limit: 2_000,
				}),
			)
			expect(response.data.length).toBeGreaterThan(0)
			expect(response.data.length).toBeLessThanOrEqual(maxFittingRows)
			expect(response.nextCursor).toEqual({
				timestamp: response.data.at(-1)?.timestamp,
				spanId: response.data.at(-1)?.spanId,
			})
			expect(Arr.map(queries, (q) => q.limit)).toEqual([2_001, 501, 126])
		}).pipe(Effect.provide(layer))
	})

	it.effect("still loads event-backed content for spans returned after adaptive shrinking", () => {
		const INPUT = '[{"role":"user","content":"from span event"}]'
		const { layer } = layerWith((sql, context) => {
			if (context === "aiSpanContentEvents") {
				return Effect.succeed([
					{
						traceId: TRACE_ID,
						spanId: "span-0000",
						eventsName: [Integrations.AI_INFERENCE_DETAILS_EVENT],
						eventsAttributes: [{ "gen_ai.input.messages": INPUT }],
					},
				])
			}
			if (context === "aiLogContentEvents") return Effect.succeed([])
			const requested = limitOf(sql)
			if (requested > 20) return Effect.fail(byteCapError())
			return Effect.succeed([
				{
					...spanRow(0),
					spanAttributes: { "maple_ai.vendor.id": "otel_genai", "maple_ai.llm_call": "1" },
				},
			])
		})

		return Effect.gen(function* () {
			const response = yield* readAiSessionSpans(
				tenant,
				new GetAiSessionSpansRequest({
					sessionId: `trace:${TRACE_ID}`,
					startTime: START,
					endTime: END,
					traceIds: [TRACE_ID],
					limit: 100,
				}),
			)
			expect(response.data).toHaveLength(1)
			expect(response.data[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps cursor when a 1-span page only succeeds without lookahead", () => {
		const { layer, queries } = layerWith((sql, context) => {
			if (context !== "aiTracesSpans") return Effect.succeed([])
			const requested = limitOf(sql)
			if (requested > 1) return Effect.fail(byteCapError())
			return Effect.succeed([spanRow(0)])
		})

		return Effect.gen(function* () {
			const response = yield* readAiSessionSpans(
				tenant,
				new GetAiSessionSpansRequest({
					sessionId: `trace:${TRACE_ID}`,
					startTime: START,
					endTime: END,
					traceIds: [TRACE_ID],
					limit: 16,
				}),
			)
			expect(response.data).toHaveLength(1)
			expect(response.nextCursor).toEqual({
				timestamp: response.data[0]?.timestamp,
				spanId: response.data[0]?.spanId,
			})
			expect(Arr.map(queries, (q) => q.limit)).toEqual([17, 5, 2, 1])
		}).pipe(Effect.provide(layer))
	})

	it.effect("fails with AiSessionTooLargeError when even a single span exceeds the byte cap", () => {
		const { layer } = layerWith(() => Effect.fail(byteCapError()))

		return Effect.gen(function* () {
			const exit = yield* readAiSessionSpans(
				tenant,
				new GetAiSessionSpansRequest({
					sessionId: `trace:${TRACE_ID}`,
					startTime: START,
					endTime: END,
					traceIds: [TRACE_ID],
					limit: 16,
				}),
			).pipe(Effect.exit)

			expect(exit._tag).toBe("Failure")
			if (exit._tag === "Failure") {
				expect(JSON.stringify(exit.cause)).toContain("AiSessionTooLargeError")
			}
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"preserves message structure and newest user prompt after SQL trimming of oversized histories",
		() => {
			const trimmedHistory = JSON.stringify([
				{ role: "system", content: "You are a helpful assistant." },
				{ role: "user", content: "Initial request" },
				{ role: "tool", tool_call_id: "call_1", content: `${Str.repeat(4_000)("x")}… [truncated]` },
				{ role: "assistant", content: "I checked the metrics." },
				{ role: "user", content: "Summarize the Q4 report" },
			])
			const { layer } = layerWith((_sql, context) =>
				context === "aiTracesSpans"
					? Effect.succeed([spanRow(0, { "gen_ai.input.messages": trimmedHistory })])
					: Effect.succeed([]),
			)

			return Effect.gen(function* () {
				const response = yield* readAiSessionSpans(
					tenant,
					new GetAiSessionSpansRequest({
						sessionId: `trace:${TRACE_ID}`,
						startTime: START,
						endTime: END,
						traceIds: [TRACE_ID],
						limit: 10,
					}),
				)
				const span = response.data[0]
				expect(span).toBeDefined()
				if (span === undefined) return
				expect(lastUserMessageText(span.genAi.inputMessages)).toBe("Summarize the Q4 report")
				const messages = spanMessages(span)
				expect(messages).toHaveLength(5)
				expect(messages.at(-1)?.parts).toEqual([{ kind: "text", text: "Summarize the Q4 report" }])
			}).pipe(Effect.provide(layer))
		},
	)
})
