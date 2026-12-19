/**
 * The two things an approved proposal is refused for before anything is built.
 *
 * The tool check is the one that matters: `MUTATING_TOOL_NAMES` is the last thing standing
 * between an entry in a session's own log and a tool execution under the approver's roles.
 * Reaching it at all means the ruleset that proposes and the allowlist that applies have drifted
 * apart.
 *
 * Both answers are returned before the MCP service graph or a database connection is reached, so
 * this runs without either. Everything past that point needs a real deployment.
 */
import { assert, describe, it } from "vitest"
import type { ChatConnectorOrigin } from "@maple/domain/chat-session"
import { UserId } from "@maple/primitives"
import { Effect, Schema } from "effect"
import { applyChatProposal } from "./apply-proposal"

const ADA: ChatConnectorOrigin = {
	kind: "connector",
	connectorId: "testchat",
	workspaceId: "workspace-1",
	externalUserId: "author-1",
	displayName: "Ada",
}

const run = (input: Parameters<typeof applyChatProposal>[0]) => Effect.runPromise(applyChatProposal(input))

const apply = (overrides: { sessionId?: string; tool?: string; actingUserId?: string }) =>
	run({
		env: {},
		sessionId: "org_1:bot-testchat-c1",
		approver: ADA,
		actingUserId: Schema.decodeSync(UserId)("user_ada"),
		tool: "create_alert_rule",
		input: {},
		...overrides,
	})

describe("refusing an approved proposal before it runs", () => {
	it("refuses the manual MCP capture path even for a recorded proposal", async () => {
		const result = await apply({ tool: "create_probe" })
		assert.isTrue(result.isError)
		assert.include(result.output, "verified investigation")
	})

	it("refuses it for an app approver too, whose own roles do not widen the allowlist", async () => {
		const result = await run({
			env: {},
			sessionId: "org_1:tab-1",
			approver: { kind: "app" },
			tenant: { orgId: "org_1", userId: "user_ada", roles: ["org:admin"], authMode: "clerk" },
			tool: "search_traces",
			input: {},
		})

		assert.isTrue(result.isError)
		assert.include(result.output, "is not a change Maple applies from an approval")
	})

	it("refuses an app approver whose tenant is another org's", async () => {
		const result = await run({
			env: {},
			sessionId: "org_1:tab-1",
			approver: { kind: "app" },
			tenant: { orgId: "org_2", userId: "user_ada", roles: ["org:admin"], authMode: "clerk" },
			tool: "create_alert_rule",
			input: {},
		})

		assert.isTrue(result.isError)
		assert.include(result.output, "another organization")
	})

	it("refuses a conversation whose id names no organization", async () => {
		const result = await apply({ sessionId: "no-org-here" })

		assert.isTrue(result.isError)
		assert.include(result.output, "does not name an organization")
	})
})
