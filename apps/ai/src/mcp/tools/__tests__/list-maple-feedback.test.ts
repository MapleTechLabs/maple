import { afterEach, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Context, Effect, Layer, Result, Schema } from "effect"
import { OrgId, RoleName, UserId, type TenantContext } from "@maple/domain/http"
import { ListMapleFeedbackOutput } from "@maple/domain/mcp-outputs"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AgentFeedbackService } from "@maple/backend/services/feedback/AgentFeedbackService"
import { type AuditActorInfo, CurrentAuditActor } from "@maple/backend/services/auth/audit-actor"
import { testEnv } from "@maple/backend/services/integrations/vcs/__tests__/harness"
import { UNTRUSTED_TELEMETRY_NOTICE } from "../../lib/tool-doc"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const INTERNAL = Schema.decodeSync(OrgId)("org_maple_internal")
const CUSTOMER = Schema.decodeSync(OrgId)("org_customer")
const USER = Schema.decodeSync(UserId)("user_feedback")

const tenant = (orgId: OrgId, role = "root"): TenantContext => ({
	orgId,
	userId: USER,
	roles: [Schema.decodeSync(RoleName)(role)],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)(role)]),
	authMode: "self_hosted",
})

const OAUTH_USER: AuditActorInfo = { type: "user", source: "mcp" }

const layer = (
	orgId: OrgId,
	options: {
		/** An explicit undefined is a call with no transport actor; a missing one is the OAuth user. */
		readonly actor?: AuditActorInfo | undefined
		readonly env?: Record<string, unknown>
		readonly role?: string
	} = {},
) =>
	Layer.mergeAll(
		AgentFeedbackService.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					createTestDb(createdDbs).layer,
					testEnv(options.env ?? { MAPLE_INTERNAL_ORG_ID: INTERNAL }),
				),
			),
		),
		Layer.succeed(CurrentMcpTenant, tenant(orgId, options.role)),
		Layer.succeed(CurrentAuditActor, "actor" in options ? options.actor : OAUTH_USER),
	)

// The registry's requirements name every tool's services; this tool reaches only the ones above.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (params: unknown) =>
	executeRegisteredMcpToolUnscoped("list_maple_feedback", params, "mcp").pipe(
		Effect.result,
		withoutUnreachedServices,
	)

const expectRefused = (result: Result.Result<unknown, { readonly _tag: string }>) => {
	expect(Result.isFailure(result)).toBe(true)
	if (Result.isFailure(result)) {
		// The registry refuses a caller without the permission, the service a customer org.
		expect(result.failure).toMatchObject({
			_tag: "@maple/mcp/errors/McpAuthInvalidError",
			reason: expect.stringMatching(/^insufficient_(scope|permission)$/),
		})
	}
}

const seed = Effect.gen(function* () {
	const service = yield* AgentFeedbackService
	yield* Effect.forEach([INTERNAL, CUSTOMER], (orgId) =>
		service.submit(orgId, USER, {
			kind: "bug",
			summary: `from ${orgId}`,
			reason: "Secret customer context",
			agent: { type: "coding_agent" },
			source: "mcp",
		}),
	)
})

describe("list_maple_feedback", () => {
	it.effect("gives Maple's internal org every org's feedback", () =>
		Effect.gen(function* () {
			yield* seed
			const result = yield* call({})
			expect(Result.isSuccess(result)).toBe(true)
			if (Result.isSuccess(result)) {
				const output = Schema.decodeUnknownSync(ListMapleFeedbackOutput)(
					result.success.structuredContent,
				)
				expect(Arr.map(output.reports, (report) => report.orgId).sort()).toEqual(
					[CUSTOMER, INTERNAL].sort(),
				)
				const text = result.success.content[0]?.text ?? ""
				expect(text).toContain("Secret customer context")
				expect(text).toContain(UNTRUSTED_TELEMETRY_NOTICE)
				expect(text).toContain("```telemetry\nSecret customer context\n```")
			}
		}).pipe(Effect.provide(layer(INTERNAL))),
	)

	it.effect("omits the untrusted notice when no feedback matches", () =>
		Effect.gen(function* () {
			const result = yield* call({})
			expect(Result.isSuccess(result)).toBe(true)
			if (Result.isSuccess(result)) {
				const text = result.success.content[0]?.text ?? ""
				expect(text).toContain("No feedback matches these filters.")
				expect(text).not.toContain(UNTRUSTED_TELEMETRY_NOTICE)
			}
		}).pipe(Effect.provide(layer(INTERNAL))),
	)

	it.effect("refuses an internal-org analyst", () =>
		Effect.gen(function* () {
			yield* seed
			expectRefused(yield* call({}))
		}).pipe(Effect.provide(layer(INTERNAL, { role: "org:analyst" }))),
	)

	it.effect("refuses a customer org, even for its own feedback", () =>
		Effect.gen(function* () {
			yield* seed
			expectRefused(yield* call({ org_id: CUSTOMER }))
		}).pipe(Effect.provide(layer(CUSTOMER))),
	)

	it.effect("refuses Maple's own agents and the bot (internal service token) in the internal org", () =>
		Effect.gen(function* () {
			yield* seed
			expectRefused(yield* call({}))
		}).pipe(Effect.provide(layer(INTERNAL, { actor: { type: "system", source: "system" } }))),
	)

	it.effect("refuses an in-process call that carries no transport actor", () =>
		Effect.gen(function* () {
			yield* seed
			expectRefused(yield* call({}))
		}).pipe(Effect.provide(layer(INTERNAL, { actor: undefined }))),
	)

	it.effect("refuses every org while MAPLE_INTERNAL_ORG_ID is unset", () =>
		Effect.gen(function* () {
			yield* seed
			expectRefused(yield* call({}))
		}).pipe(Effect.provide(layer(INTERNAL, { env: {} }))),
	)
})
