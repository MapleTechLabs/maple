import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { chatSessionClient, durableObjectFailure, type ChatSessionRpc } from "./chat-session-stub"

// A failed DO call reaches the route wrapped twice: our `ChatSessionCallError` around alchemy's
// `RpcCallError` around the runtime's own error, which is the one carrying the flags.

const runtimeError = (message: string, flags: { retryable?: boolean; overloaded?: boolean }) =>
	Object.assign(new Error(message), flags)

/** An RPC whose `history` fails the way alchemy's stub does: the runtime error inside a wrapper. */
const rpcFailingWith = (cause: Error) => {
	const wrapped = { _tag: "RpcCallError", method: "history", cause }
	const failing = () => Effect.fail(wrapped)
	const rpc: ChatSessionRpc<unknown> = {
		cursor: failing,
		running: failing,
		history: failing,
		since: failing,
		subscribe: failing,
		append: failing,
		beginTurn: failing,
		settleProposal: failing,
		holdsTurn: failing,
		endTurn: failing,
		abort: failing,
		erase: failing,
		alarm: () => Effect.void,
	}
	return chatSessionClient(rpc)
}

describe("durableObjectFailure", () => {
	it("reads the runtime's flags and message through the RPC wrappers", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				rpcFailingWith(
					runtimeError("Durable Object reset because its code was updated.", { retryable: true }),
				).history(),
			),
		)
		expect(durableObjectFailure(error.cause)).toEqual({
			retryable: true,
			overloaded: false,
			detail: "Durable Object reset because its code was updated.",
		})
	})

	it("reports an overloaded object as such", () => {
		expect(
			durableObjectFailure(
				runtimeError("Too many requests queued.", { retryable: true, overloaded: true }),
			),
		).toMatchObject({ retryable: true, overloaded: true })
	})

	it("treats a cause without flags as not retryable", () => {
		expect(durableObjectFailure("ChatSession.history is not faked")).toEqual({
			retryable: false,
			overloaded: false,
			detail: "ChatSession.history is not faked",
		})
	})

	it("stops on a cause chain that loops back on itself", () => {
		const looped = new Error("loop")
		looped.cause = looped
		expect(durableObjectFailure(looped)).toEqual({ retryable: false, overloaded: false, detail: "loop" })
	})
})
