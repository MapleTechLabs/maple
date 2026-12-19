/**
 * The wire contract's own test.
 *
 * Every assertion here stands for something a client badges on: the terminal reason it shows, the
 * task ref that routes a sub-agent's output into its card, and the proposal flag that decides
 * whether a mutating call renders as "will do" or "did". A regression in this file is a regression
 * the browser and the iOS app both see.
 */
import { assert, describe, it } from "vitest"

import { type ToolUiPayload } from "../mcp/tools/llm-tools"
import { makeTextSanitizer, toChatEvents, type AdapterContext } from "./events"
import { Array as Arr, String as Str } from "effect"

/**
 * Engine events are structural here on purpose.
 *
 * Constructing them through their schemas would assert that the schemas exist, not that the mapping
 * is right, and it would couple this test to field names the adapter already pins by compiling.
 */
const event = (tag: string, fields: Record<string, unknown> = {}): never =>
	({ _tag: tag, ...fields }) as never

/**
 * One sanitizer across these cases, which is safe only because every one of them writes prose that
 * passes straight through and leaves it empty. A case that ends mid-tag belongs in the sanitizer's
 * own describe below, with a sanitizer of its own.
 */
const base: AdapterContext = { messageId: "msg-1", sanitizer: makeTextSanitizer() }

describe("toChatEvents", () => {
	it("carries a call's UI payload beside the model's text, once", () => {
		const ui: ToolUiPayload = { __maple_ui: true, tool: "list_services", data: { services: [] } }
		const pending = new Map([["c", ui]])
		const context: AdapterContext = {
			...base,
			uiOf: (callId) => {
				const found = pending.get(callId)
				pending.delete(callId)
				return found
			},
		}
		assert.deepEqual(
			toChatEvents(event("ToolCallSucceeded", { toolCallId: "c", result: "rows" }), context),
			[{ type: "tool-result", messageId: "msg-1", callId: "c", output: { text: "rows", ui } }],
		)
		assert.deepEqual(
			toChatEvents(event("ToolCallSucceeded", { toolCallId: "c", result: "rows" }), context),
			[{ type: "tool-result", messageId: "msg-1", callId: "c", output: "rows" }],
		)
	})

	describe("sub-agents", () => {
		const delegation = { toolCallId: "call-9", targetAgentId: "explore" }
		const task = { id: "call-9", agent: "explore", parentMessageId: "msg-1" }

		it("closes the card on each terminal outcome", () => {
			assert.deepEqual(
				toChatEvents(event("SubagentCompleted", { ...delegation, finishReason: "stop" }), base),
				[{ type: "turn-end", messageId: "call-9", reason: "stop", task }],
			)
			assert.deepEqual(
				toChatEvents(
					event("SubagentCompleted", { ...delegation, finishReason: "budget-exhausted" }),
					base,
				),
				[{ type: "turn-end", messageId: "call-9", reason: "max-steps", task }],
			)
			assert.deepEqual(
				toChatEvents(event("SubagentFailed", { ...delegation, message: "tool gone" }), base),
				[{ type: "turn-end", messageId: "call-9", reason: "error", error: "tool gone", task }],
			)
			assert.deepEqual(
				toChatEvents(event("SubagentInterrupted", { ...delegation, reason: "cancelled" }), base),
				[{ type: "turn-end", messageId: "call-9", reason: "aborted", task }],
			)
		})
	})
})

/**
 * Markup the model wrote into `content`, which a channel would print verbatim.
 *
 * Every case arrives in chunks, because that is how a delta stream delivers one: a tag split
 * across two deltas is what a per-delta regex gets wrong, and the reason this keeps state at all.
 */
describe("makeTextSanitizer", () => {
	const stripped = (chunks: ReadonlyArray<string>) => {
		const sanitizer = makeTextSanitizer()
		const text = Arr.join(Arr.map(chunks, sanitizer.strip), "")
		return { text, leaked: sanitizer.leaked() }
	}

	it("drops a tool call written as text and names the tag once", () => {
		const call = "<tool_call>search_errors<arg_key>service</arg_key></tool_call>"
		const { text, leaked } = stripped(["Errors are up.", Str.slice(0, 9)(call), Str.slice(9)(call)])

		assert.equal(text, "Errors are up.")
		assert.equal(leaked, "<tool_call>")
	})

	it("takes the rest of the turn with a block the model never closes", () => {
		const { text, leaked } = stripped(["The answer. <tool_call>search", "_errors<arg_key>svc"])

		assert.equal(text, "The answer. ")
		assert.equal(leaked, "<tool_call>")
	})

	it("reports nothing for a turn that only ever wrote prose", () => {
		assert.equal(stripped(["1 < 2 and 2 > 1"]).leaked, undefined)
	})

	it("keeps a tag the model quoted, rather than eating the reply that explains it", () => {
		const { text, leaked } = stripped(["I never write `<tool", "_call>` in a reply. Here is why."])

		assert.equal(text, "I never write `<tool_call>` in a reply. Here is why.")
		assert.equal(leaked, undefined)
	})
})
