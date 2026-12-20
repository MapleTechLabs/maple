import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { WarehouseConfigError, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import * as Integrations from "@maple/query-engine-integrations"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { Effect, Layer, Schema, String as Str } from "effect"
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

describe("mapAiSpansWithEventContent", () => {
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
})
