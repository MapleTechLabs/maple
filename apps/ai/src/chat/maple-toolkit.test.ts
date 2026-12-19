/** The Maple toolkit a chat run offers, and what it pins for a review session. */
import { UserId, OrgId } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import type { TenantContext } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { assert, describe, it } from "vitest"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { noRepositoryWarmup } from "../../test/chat/tool-executor"
import { buildChatToolkit } from "./maple-toolkit"
import { PR_REVIEW_RULESET } from "./permissions"

const orgId = Schema.decodeSync(OrgId)("org_test")
const human = Schema.decodeSync(UserId)("user_test")

const tenantFor = (userId: UserId): TenantContext => ({
	orgId,
	userId,
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

describe("buildChatToolkit", () => {
	const recordingExecutor = () => {
		const calls: Array<{ readonly name: string; readonly params: unknown }> = []
		const executor: McpToolExecutorApi = {
			...noRepositoryWarmup,
			execute: (_tenant, name, params) => {
				calls.push({ name, params })
				return Effect.succeed({ content: [{ type: "text" as const, text: `${name} ran` }] })
			},
		}
		return { executor, calls }
	}
	const PULL_REQUEST = { repository: "MapleTechLabs/maple", number: 2175 }

	it("reads the session's repository whatever repository the model names", async () => {
		{
			const { executor, calls } = recordingExecutor()
			const { handlers } = buildChatToolkit(
				executor,
				tenantFor(human),
				PR_REVIEW_RULESET,
				"chat",
				"record",
				undefined,
				undefined,
				undefined,
				PULL_REQUEST,
			)
			const read = { repository: "MapleTechLabs/other", ref: "main", path: "a.ts" }

			assert.isDefined(handlers.sandbox_read_file)
			assert.isDefined(handlers.search_source_code)
			await Effect.runPromise(handlers.sandbox_read_file(read, {}))
			await Effect.runPromise(
				handlers.search_source_code({ repository: "octo/private", query: "token" }, {}),
			)

			assert.deepEqual(calls, [
				{ name: "sandbox_read_file", params: { ...read, repository: PULL_REQUEST.repository } },
				{
					name: "search_source_code",
					params: { repository: PULL_REQUEST.repository, query: "token" },
				},
			])
		}
		{
			// does not let a review list the organization's other repositories
			const { executor } = recordingExecutor()
			const { handlers } = buildChatToolkit(
				executor,
				tenantFor(human),
				PR_REVIEW_RULESET,
				"chat",
				"record",
			)

			assert.isUndefined(handlers.list_source_repositories)
		}
	})
})
