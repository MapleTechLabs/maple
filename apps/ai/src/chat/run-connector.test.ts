/**
 * A connector turn through the real engine and a scripted model: what the model is offered and
 * what reaches the executor, for an asker Maple can name and for one it cannot.
 */
import { OrgId, UserId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import {
	ChatConnectorId,
	ChatConversationKey,
	connectorSessionId,
	type ChatTurnOrigin,
} from "@maple/domain/chat-session"
import type { TenantContext } from "@maple/domain/http"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import { ExternalUserId } from "@maple/primitives"
import { Effect, Schema } from "effect"

import { assert, describe, it } from "vitest"
import type { McpToolExecutorApi } from "../mcp/dispatcher"

import { noRepositoryWarmup } from "../../test/chat/tool-executor"

import { agentForSession } from "./agents"

import { dataSourcesContext } from "./turn-runner"

const ORG = Schema.decodeSync(OrgId)("org_test")
const TENANT: TenantContext = {
	orgId: ORG,
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}
const SESSION = connectorSessionId(
	ORG,
	Schema.decodeSync(ChatConnectorId)("testchat"),
	Schema.decodeSync(ChatConversationKey)("c1"),
)

/** Someone the host could not resolve to a Maple user: a connector with no account linking. */
const ANONYMOUS: ChatTurnOrigin = {
	kind: "connector",
	connectorId: Schema.decodeSync(ChatConnectorId)("testchat"),
	workspaceId: "w1",
	externalUserId: Schema.decodeSync(ExternalUserId)("u-1"),
	displayName: "Ada",
}
const LINKED: ChatTurnOrigin = { ...ANONYMOUS, actingUserId: Schema.decodeSync(UserId)("user_ada") }

/** Answers every tool, recording what it was asked for, on which surface, and each data source read. */
const recordingExecutor = () => {
	const dispatched: Array<{ readonly name: string; readonly surface: McpToolSurface }> = []
	const reads = { dataSources: 0 }
	const executor: McpToolExecutorApi = {
		...noRepositoryWarmup,
		execute: (_tenant, name, _input, surface) =>
			Effect.sync(() => {
				dispatched.push({ name, surface })
				return { content: [{ type: "text" as const, text: `${name} ran` }] }
			}),
		listDataSources: () =>
			Effect.sync(() => {
				reads.dataSources += 1
				return []
			}),
	}
	return { executor, dispatched, reads }
}

describe("the data sources a turn's prompt names", () => {
	const context = (origin: ChatTurnOrigin, executor: McpToolExecutorApi) =>
		Effect.runPromise(
			dataSourcesContext(agentForSession(SESSION), origin, executor, TENANT, {
				sessionId: SESSION,
				turnId: "msg-1",
			}),
		)

	it("reads them once for a linked asker and for the app", async () => {
		const { executor, reads } = recordingExecutor()
		await context(LINKED, executor)
		await context({ kind: "app" }, executor)

		assert.equal(reads.dataSources, 2)
	})
})
