import { assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Context, Effect, Layer, Result, Schema } from "effect"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const ISSUE = "00000000-0000-4000-8000-0000000000c1"

const tenantWith = (permissions: ReadonlyArray<Policy.Permission>): TenantContext => ({
	orgId: Schema.decodeSync(OrgId)("org_issue_permissions"),
	userId: Schema.decodeSync(UserId)("user_issue_permissions"),
	roles: [],
	permissions,
	authMode: "self_hosted",
})

// The registry's requirements name every tool's services; a refused call reaches none of them.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, params: unknown, permissions: ReadonlyArray<Policy.Permission>) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(
		Effect.result,
		Effect.provide(Layer.succeed(CurrentMcpTenant, tenantWith(permissions))),
		withoutUnreachedServices,
	)

const AI_ACT_ONLY: ReadonlyArray<Policy.Permission> = ["telemetry:read", "ai:act"]

describe("error issue changes over MCP need error_issues:triage", () => {
	it.effect("refuses propose_fix to a role that may act through Maple AI but not triage", () =>
		Effect.gen(function* () {
			const result = yield* call(
				"propose_fix",
				{ issue_id: ISSUE, patch_summary: "Guard the null cart" },
				AI_ACT_ONLY,
			)
			assert.isTrue(Result.isFailure(result))
			if (Result.isFailure(result)) {
				assert.deepInclude(result.failure, {
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					message: Policy.denialFor("error_issues:triage").message,
				})
			}
		}),
	)

	it.effect("refuses link_pull_request to a role that may act through Maple AI but not triage", () =>
		Effect.gen(function* () {
			const result = yield* call(
				"link_pull_request",
				{ issue_id: ISSUE, pull_request_url: "https://github.com/acme/shop/pull/7" },
				AI_ACT_ONLY,
			)
			assert.isTrue(Result.isFailure(result))
			if (Result.isFailure(result)) {
				assert.deepInclude(result.failure, {
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					message: Policy.denialFor("error_issues:triage").message,
				})
			}
		}),
	)

	it.effect("lets a triager through to the tool's own checks", () =>
		Effect.gen(function* () {
			const result = yield* call("propose_fix", { issue_id: ISSUE, patch_summary: "   " }, [
				"telemetry:read",
				"error_issues:triage",
			])
			assert.isTrue(Result.isFailure(result))
			if (Result.isFailure(result)) {
				assert.strictEqual(result.failure._tag, "@maple/mcp/errors/McpInvalidInputError")
			}
		}),
	)
})
