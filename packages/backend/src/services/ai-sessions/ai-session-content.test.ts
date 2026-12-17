import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { WarehouseConfigError, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import * as Integrations from "@maple/query-engine-integrations"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { mapAiSpansWithEventContent } from "./ai-session-content"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_ai_session_content"),
	userId: Schema.decodeSync(UserId)("user_ai_session_content"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const TRACE = "0af7651916cd43dd8448eb211c80319c"
const INPUT = '[{"role":"user","content":"Where is my order?"}]'
const OUTPUT = '[{"role":"assistant","content":"It ships today."}]'

const row = (spanId: string, attributes: Record<string, string>): Integrations.AiSessionSpansOutput => ({
	traceId: TRACE,
	spanId,
	parentSpanId: "",
	spanName: "chat gpt-4.1-mini",
	spanKind: "Client",
	serviceName: "support-agent",
	durationMs: 1500,
	statusCode: "Ok",
	statusMessage: "",
	timestamp: "2026-11-22 10:00:00.000000000",
	spanAttributes: attributes,
})

const CALL = { "maple_ai.vendor.id": "otel_genai", "maple_ai.llm_call": "1" }

type Rows = ReadonlyArray<Record<string, unknown>>

/** A warehouse answering each statement by the table it reads, recording the statements. */
const layerWith = (rowsFor: (sql: string) => Effect.Effect<Rows, WarehouseConfigError>) => {
	const statements: string[] = []
	const warehouse = makeWarehouseServiceStub({
		// SAFETY: these reads hand the stub a plain compiled query, never a capability compile.
		compiledQueryBounded: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) => {
			const query = compiledQueryOf(compiled)
			statements.push(query.sql)
			return rowsFor(query.sql).pipe(
				Effect.flatMap((rows) => query.decodeRows(rows).pipe(Effect.orDie)),
			)
		}) as never,
	})
	return { layer: Layer.succeed(WarehouseQueryService, warehouse), statements }
}

const detailsEvent = (spanId: string) => ({
	traceId: TRACE,
	spanId,
	eventsName: [Integrations.AI_INFERENCE_DETAILS_EVENT],
	eventsAttributes: [{ "gen_ai.input.messages": INPUT, "gen_ai.output.messages": OUTPUT }],
})

const logRow = (spanId: string, name: string, body: string) => ({
	traceId: TRACE,
	spanId,
	name,
	body,
	attributes: { "event.name": name },
	timestamp: "2026-11-22 10:00:00.100000000",
})

const reads = (statements: ReadonlyArray<string>) =>
	Arr.map(statements, (sql) => (Str.includes("FROM logs")(sql) ? "logs" : "traces"))

describe("mapAiSpansWithEventContent", () => {
	it.effect("reads nothing when every call holds its content in its attributes", () => {
		const { layer, statements } = layerWith(() => Effect.succeed([]))
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [
				row("a1", { ...CALL, "gen_ai.input.messages": INPUT, "gen_ai.output.messages": OUTPUT }),
				// A tool call and a span the gateway did not classify are never looked up.
				row("a2", { "maple_ai.vendor.id": "otel_genai", "maple_ai.tool_call": "1" }),
				row("a3", {}),
			])
			expect(statements).toEqual([])
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
			expect(spans[1]?.genAi.inputMessages).toBeUndefined()
		}).pipe(Effect.provide(layer))
	})

	it.effect("fills a call from its span events and reads no log when they hold the content", () => {
		const { layer, statements } = layerWith((sql) =>
			Effect.succeed(Str.includes("FROM logs")(sql) ? [] : [detailsEvent("b1")]),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [row("b1", CALL)])
			expect(reads(statements)).toEqual(["traces"])
			expect(statements[0]).toContain("SpanId IN ('b1')")
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
			expect(spans[0]?.genAi.outputMessages).toEqual(JSON.parse(OUTPUT))
		}).pipe(Effect.provide(layer))
	})

	it.effect("looks up log records only for the calls whose span events held nothing", () => {
		const { layer, statements } = layerWith((sql) =>
			Effect.succeed(
				Str.includes("FROM logs")(sql)
					? [
							logRow("c2", "gen_ai.user.message", '{"content":"Cancel it."}'),
							logRow(
								"c2",
								"gen_ai.choice",
								'{"finish_reason":"stop","message":{"content":"Done."}}',
							),
						]
					: [detailsEvent("c1")],
			),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [
				row("c1", CALL),
				row("c2", CALL),
				row("c3", CALL),
			])
			expect(reads(statements)).toEqual(["traces", "logs"])
			expect(statements[0]).toContain("SpanId IN ('c1', 'c2', 'c3')")
			expect(statements[1]).toContain("SpanId IN ('c2', 'c3')")
			expect(statements[1]).toContain(`TraceId IN ('${TRACE}')`)
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
			expect(spans[1]?.genAi.inputMessages).toEqual([{ role: "user", content: "Cancel it." }])
			expect(spans[1]?.genAi.outputMessages).toEqual([
				{ role: "assistant", content: "Done.", finish_reason: "stop" },
			])
			// Capture was off for the third call: it stays a call with no transcript.
			expect(spans[2]?.genAi.inputMessages).toBeUndefined()
			expect(spans[2]?.spanId).toBe("c3")
		}).pipe(Effect.provide(layer))
	})

	const SYSTEM = '[{"type":"text","content":"Be brief."}]'
	const systemOnly = (spanId: string) => ({
		traceId: TRACE,
		spanId,
		eventsName: [Integrations.AI_INFERENCE_DETAILS_EVENT],
		eventsAttributes: [{ "gen_ai.system_instructions": SYSTEM }],
	})

	it.effect("still looks in the logs for a call whose span events held system instructions alone", () => {
		const { layer, statements } = layerWith((sql) =>
			Effect.succeed(
				Str.includes("FROM logs")(sql)
					? [logRow("g1", "gen_ai.user.message", '{"content":"Cancel it."}')]
					: [systemOnly("g1")],
			),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [row("g1", CALL)])
			expect(reads(statements)).toEqual(["traces", "logs"])
			expect(spans[0]?.genAi.inputMessages).toEqual([{ role: "user", content: "Cancel it." }])
			expect(spans[0]?.genAi.systemInstructions).toEqual(JSON.parse(SYSTEM))
		}).pipe(Effect.provide(layer))
	})

	it.effect("reads no log for a call whose span events hold an older prompt event", () => {
		const PROMPT = '[{"role":"user","content":"Hi"}]'
		const { layer, statements } = layerWith((sql) =>
			Effect.succeed(
				Str.includes("FROM logs")(sql)
					? [logRow("i1", "gen_ai.choice", '{"message":{"content":"Hello."}}')]
					: [
							{
								traceId: TRACE,
								spanId: "i1",
								eventsName: ["gen_ai.content.prompt"],
								eventsAttributes: [{ "gen_ai.prompt": PROMPT }],
							},
						],
			),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [row("i1", CALL)])
			expect(reads(statements)).toEqual(["traces"])
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(PROMPT))
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps the system instructions when that log read fails", () => {
		const { layer } = layerWith((sql) =>
			Str.includes("FROM logs")(sql)
				? Effect.fail(
						new WarehouseConfigError({
							message: "budget exceeded",
							pipeName: "aiLogContentEvents",
							clickhouseType: "TIMEOUT_EXCEEDED",
						}),
					)
				: Effect.succeed([systemOnly("h1")]),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [row("h1", CALL)])
			expect(spans[0]?.genAi.systemInstructions).toEqual(JSON.parse(SYSTEM))
			expect(spans[0]?.genAi.inputMessages).toBeUndefined()
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps what the span events held when the log read fails", () => {
		const { layer, statements } = layerWith((sql) =>
			Str.includes("FROM logs")(sql)
				? Effect.fail(
						new WarehouseConfigError({
							message: "budget exceeded",
							pipeName: "aiLogContentEvents",
							clickhouseType: "TIMEOUT_EXCEEDED",
						}),
					)
				: Effect.succeed([detailsEvent("e1")]),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [row("e1", CALL), row("e2", CALL)])
			expect(reads(statements)).toEqual(["traces", "logs"])
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
			expect(spans[1]?.genAi.inputMessages).toBeUndefined()
		}).pipe(Effect.provide(layer))
	})

	it.effect("asks for a row per span when two traces of the page share a span id", () => {
		const OTHER = "1bf7651916cd43dd8448eb211c80319d"
		const { layer, statements } = layerWith((sql) =>
			Effect.succeed(
				Str.includes("FROM logs")(sql)
					? []
					: [detailsEvent("f1"), { ...detailsEvent("f1"), traceId: OTHER }],
			),
		)
		return Effect.gen(function* () {
			const spans = yield* mapAiSpansWithEventContent(tenant, [
				row("f1", CALL),
				{ ...row("f1", CALL), traceId: OTHER },
			])
			expect(statements[0]).toContain("LIMIT 2")
			expect(spans[0]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
			expect(spans[1]?.genAi.inputMessages).toEqual(JSON.parse(INPUT))
		}).pipe(Effect.provide(layer))
	})

	it.effect("keeps the spans as their attributes describe them when the events read fails", () => {
		const { layer } = layerWith(() =>
			Effect.fail(
				new WarehouseConfigError({
					message: "budget exceeded",
					pipeName: "aiSpanContentEvents",
					clickhouseType: "TIMEOUT_EXCEEDED",
				}),
			),
		)
		return Effect.gen(function* () {
			const page = [row("d1", CALL)]
			const spans = yield* mapAiSpansWithEventContent(tenant, page)
			expect(spans).toEqual(Integrations.mapAiSpans(page))
		}).pipe(Effect.provide(layer))
	})
})
