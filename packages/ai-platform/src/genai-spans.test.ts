/**
 * The budgets on Gen-AI content attributes. Input messages replay the whole transcript on every step
 * and tool results run to 50k, so these paths run in production far more often than the happy one.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Exit, Option, String as Str } from "effect"
import { makeRecordingTracer } from "@maple/backend/testing/recording-tracer"
import {
	genAiContentFor,
	messagesJson,
	toolCallJson,
	withReturnedToolFailuresOk,
	withRunSessionAttributes,
	withToolCallContent,
} from "./genai-spans"

const TRUNCATION_MARKER = "…[truncated]"

describe("messagesJson", () => {
	it("truncates the payloads of a newest message that outweighs the budget, rather than dropping it", () => {
		const { json, dropped } = messagesJson(
			[
				{
					role: "tool",
					parts: [{ type: "tool_call_response", id: "t1", response: Str.repeat(5_000)("x") }],
				},
			],
			1_000,
		)

		assert.strictEqual(dropped, 0)
		assert.isBelow(json.length, 1_000)
		assert.isTrue(Str.endsWith(TRUNCATION_MARKER)(String(JSON.parse(json)[0].parts[0].response)))
	})

	it("replaces a payload JSON cannot encode instead of throwing", () => {
		const cyclic: Record<string, unknown> = {}
		cyclic.self = cyclic

		const { json } = messagesJson(
			[
				{
					role: "assistant",
					parts: [{ type: "tool_call", id: "t1", name: "query_data", arguments: cyclic }],
				},
			],
			1_000,
		)

		assert.strictEqual(JSON.parse(json)[0].parts[0].arguments, "[object Object]")
	})
})

describe("toolCallJson", () => {
	it("holds a string result to the budget once escaped", () => {
		// Maple's tool results are JSON and tables: quotes and newlines double in length when wrapped.
		const json = toolCallJson(Str.repeat(2_000)('{"row":"a"}\n'))

		assert.isAtMost(json.length, 8_000)
		assert.isTrue(Str.endsWith(TRUNCATION_MARKER)(String(JSON.parse(json).result)))
	})

	it("cuts an escape-heavy object by what its encoding costs, not to nothing", () => {
		const json = toolCallJson({ rows: Str.repeat(6_000)('\\"') })

		assert.isAtMost(json.length, 8_000)
		assert.isAbove(JSON.parse(json).prefix.length, 3_000)
	})
})

describe("withToolCallContent", () => {
	const toolSpan = (content: "record" | "redact") =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			yield* withToolCallContent(Effect.succeed({ rows: ["customer@example.com"] }), {
				description: "a tool",
				params: { query: "user_id = 42" },
				content,
			}).pipe(Effect.withSpan("execute_tool search_logs"), Effect.withTracer(tracer))
			return spans[0]?.attributes
		})

	it.effect("records the arguments and result for a run that records content", () =>
		Effect.gen(function* () {
			const attributes = yield* toolSpan("record")
			assert.include(String(attributes?.get("gen_ai.tool.call.arguments")), "user_id = 42")
			assert.include(String(attributes?.get("gen_ai.tool.call.result")), "customer@example.com")
			assert.isUndefined(attributes?.get("maple.genai.content_redacted"))
		}),
	)

	it.effect("leaves the arguments and result off for a run that redacts content", () =>
		Effect.gen(function* () {
			const attributes = yield* toolSpan("redact")
			assert.isUndefined(attributes?.get("gen_ai.tool.call.arguments"))
			assert.isUndefined(attributes?.get("gen_ai.tool.call.result"))
			assert.strictEqual(attributes?.get("maple.genai.content_redacted"), true)
			assert.strictEqual(attributes?.get("gen_ai.tool.description"), "a tool")
		}),
	)
})

describe("genAiContentFor", () => {
	it("records only for Maple's internal org, and only when it is configured", () => {
		assert.strictEqual(genAiContentFor("org_maple", "org_maple"), "record")
		assert.strictEqual(genAiContentFor("org_customer", "org_maple"), "redact")
		assert.strictEqual(genAiContentFor("org_maple", undefined), "redact")
		assert.strictEqual(genAiContentFor(undefined, "org_maple"), "redact")
	})
})

describe("withReturnedToolFailuresOk", () => {
	// The engine writes `failure_handling` on the span before it ends it with a failed exit.
	const endedSpan = (name: string, failureHandling: string) =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			yield* Effect.annotateCurrentSpan({ "effect_agent.tool.failure_handling": failureHandling }).pipe(
				Effect.andThen(Effect.fail("bad sql")),
				Effect.withSpan(name),
				Effect.withTracer(withReturnedToolFailuresOk(tracer)),
				Effect.exit,
			)
			const span = spans[0]
			assert.isDefined(span)
			assert.strictEqual(span.status._tag, "Ended")
			return { span, failed: span.status._tag === "Ended" && Exit.isFailure(span.status.exit) }
		})

	it.effect("ends a failure returned to a run_code program as Ok, with error.type", () =>
		Effect.gen(function* () {
			const { span, failed } = yield* endedSpan("execute_tool run_sql", "returned-to-caller")
			assert.isFalse(failed)
			assert.strictEqual(span.attributes.get("error.type"), "ToolCallFailed")
		}),
	)
})

describe("withRunSessionAttributes", () => {
	const SESSION = { "maple_ai.session.id": "review_1", "maple_ai.turn.id": "turn_1" }

	it.effect("files a child agent's spans under the run's session, over its own thread", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			// The engine labels a child's spans with the child's own thread, as it does in production.
			yield* Effect.void.pipe(
				Effect.withSpan("execute_tool pr_changed_files", {
					attributes: { "gen_ai.conversation.id": "thread-id_child" },
				}),
				Effect.withSpan("invoke_agent pr-review-worker", {
					attributes: { "gen_ai.conversation.id": "thread-id_child" },
				}),
				Effect.withSpan("http.request"),
				Effect.withTracer(withRunSessionAttributes(tracer, SESSION)),
			)

			const byName = (name: string) =>
				Option.getOrUndefined(Arr.findFirst(spans, (span) => span.name === name))
			for (const name of ["invoke_agent pr-review-worker", "execute_tool pr_changed_files"]) {
				assert.strictEqual(byName(name)?.attributes.get("maple_ai.session.id"), "review_1", name)
				assert.strictEqual(byName(name)?.attributes.get("maple_ai.turn.id"), "turn_1", name)
			}
			// Nothing wider: an HTTP span is not an agent span.
			assert.isUndefined(byName("http.request")?.attributes.get("maple_ai.session.id"))
		}),
	)
})
