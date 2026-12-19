/**
 * Settling a proposal the agent paused on, against the real event log.
 *
 * The property worth pinning is that **nothing the clicker sent names the tool**: the host relays
 * a session, a call id and a decision, and everything else — which tool, with which arguments,
 * under which assistant message — is read out of this object's own SQLite. A caller that could
 * name the tool would be a second, unauthorized way to run a mutation.
 *
 * Running the tool is the other unit (`apply-proposal.ts`, which builds the MCP service graph and
 * a database connection). The session takes it as a port, so the lookup, the settling and the
 * double-click window are testable without building either.
 */
import { assert, beforeEach, describe, it } from "vitest"
import type { ChatConnectorOrigin } from "@maple/domain/chat-session"

import { ChatSession, ChatSessionError, type ProposalApplier } from "./ChatSession"
import { makeFakeDurableObjectState } from "../../test/chat/fake-do-state"
import { Array as Arr, Effect, Option } from "effect"

/** Everything the applier was handed — the settlement as it arrived, plus what the log supplied. */
const applied: Array<unknown> = []
let apply: () => Promise<{ output: string; isError: boolean }> = () =>
	Promise.resolve({ output: "Created alert rule ar_1.", isError: false })

const applier: ProposalApplier = (input) =>
	Effect.suspend(() => {
		applied.push(input)
		return Effect.tryPromise({
			try: apply,
			catch: (cause) => new ChatSessionError({ message: "Failed to apply a proposal", cause }),
		})
	})

const SESSION_ID = "org_1:bot-testchat-c1"

const ADA: ChatConnectorOrigin = {
	kind: "connector",
	connectorId: "testchat",
	workspaceId: "workspace-1",
	externalUserId: "author-1",
	displayName: "Ada",
}

const makeSession = () => new ChatSession(makeFakeDurableObjectState(), {}, applier)

/** A turn that ended on a proposal: the tool has not run, and the call is waiting for a decision. */
const withProposal = (session: ChatSession, callId = "call_9") => {
	session.append({ type: "user-message", id: "u1", text: "alert me on checkout p95" })
	session.append({ type: "turn-start", messageId: "a1" })
	session.append({
		type: "tool-call",
		messageId: "a1",
		callId,
		name: "create_alert_rule",
		input: { name: "checkout p95", threshold: 1200 },
		proposed: true,
	})
	session.append({ type: "turn-end", messageId: "a1", reason: "stop" })
	return session
}

const settledCall = (session: ChatSession, callId = "call_9") =>
	Option.getOrUndefined(
		Arr.findFirst(
			Arr.flatMap(session.history(), (message) => message.toolCalls),
			(call) => call.id === callId,
		),
	)

/** Runs a settlement the way the object's RPC bridge does. */
const settleOn = (session: ChatSession, input: Parameters<ChatSession["settleProposal"]>[0]) =>
	Effect.runPromise(session.settleProposal(input))

beforeEach(() => {
	applied.length = 0
	apply = () => Promise.resolve({ output: "Created alert rule ar_1.", isError: false })
})

describe("settling a proposal", () => {
	it("declines a decision that is neither approve nor deny, and runs nothing", async () => {
		const session = withProposal(makeSession())
		// What a skewed Worker could send over RPC, where nothing decodes the decision.
		const rpcBody = JSON.parse(
			JSON.stringify({ sessionId: SESSION_ID, toolCallId: "call_9", decision: "yes", approver: ADA }),
		)

		assert.equal(await settleOn(session, rpcBody), "decided")

		assert.deepEqual(applied, [])
		assert.equal(settledCall(session)?.isError, true)
	})

	it("hands an app approver's own tenant to the applier, and names the app in a denial", async () => {
		const session = withProposal(makeSession())
		const tenant = {
			orgId: "org_1",
			userId: "user_ada",
			roles: ["org:member"],
			authMode: "clerk" as const,
		}
		const byApp = (decision: "approve" | "deny") =>
			settleOn(session, {
				sessionId: SESSION_ID,
				toolCallId: "call_9",
				decision,
				approver: { kind: "app" },
				tenant,
			})

		assert.equal(await byApp("deny"), "decided")
		assert.deepEqual(applied, [])
		assert.equal(settledCall(session)?.output, "Declined in Maple. The tool did not run.")
		// One settle semantics: the second click is refused whoever made the first.
		assert.equal(await byApp("approve"), "settled")

		const next = withProposal(makeSession(), "call_10")
		await settleOn(next, {
			sessionId: SESSION_ID,
			toolCallId: "call_10",
			decision: "approve",
			approver: { kind: "app" },
			tenant,
		})
		assert.deepEqual(applied, [
			{
				env: {},
				tool: "create_alert_rule",
				input: { name: "checkout p95", threshold: 1200 },
				sessionId: SESSION_ID,
				toolCallId: "call_10",
				decision: "approve",
				approver: { kind: "app" },
				tenant,
			},
		])
	})
})
