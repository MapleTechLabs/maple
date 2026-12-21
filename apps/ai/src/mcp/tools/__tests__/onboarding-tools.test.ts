import { expect, it } from "@effect/vitest"
import { Array as Arr, Context, Effect, Layer, Result, Schema, Option } from "effect"
import * as Policy from "@maple/domain/policy"
import { OrgId, RoleName, UserId, type TenantContext } from "@maple/domain/http"
import { ApiKeyId } from "@maple/primitives"
import { GetIngestSetupOutput, OnboardingStatusUpdateOutput } from "@maple/domain/mcp-outputs"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { IngestSetupService } from "@maple/backend-core/onboarding/IngestSetupService"
import { OnboardingAgentRunService } from "@maple/backend-core/onboarding/OnboardingAgentRunService"
import { testEnv } from "@maple/backend-vcs/__tests__/harness"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const freshDb = useFreshTestDb()

const orgId = Schema.decodeSync(OrgId)("org_onboarding_tools")
const userId = Schema.decodeSync(UserId)("user_onboarding_tools")
const owner = { orgId, userId }

const tenant = (readOnly: boolean, role: string, apiKeyId?: ApiKeyId): TenantContext => ({
	orgId,
	userId,
	roles: [Schema.decodeSync(RoleName)(role)],
	permissions: Policy.grantsOf([role]),
	authMode: "self_hosted",
	...(readOnly ? { readOnly: true as const } : undefined),
	...Option.match(Option.fromUndefinedOr(apiKeyId), {
		onNone: () => undefined,
		onSome: (apiKeyId) => ({ apiKeyId }),
	}),
})

const layer = (
	options: { readonly readOnly?: boolean; readonly role?: string; readonly apiKeyId?: ApiKeyId } = {},
) => {
	const db = freshDb().layer
	const env = testEnv({
		MAPLE_INGEST_PUBLIC_URL: "https://ingest.eu.maple.test/",
		MAPLE_APP_BASE_URL: "https://app.eu.maple.test",
	})
	return Layer.mergeAll(
		OnboardingAgentRunService.layer,
		IngestSetupService.layer,
		Layer.succeed(
			CurrentMcpTenant,
			tenant(options.readOnly ?? false, options.role ?? "root", options.apiKeyId),
		),
	).pipe(Layer.provide(Layer.mergeAll(db, env)))
}

// The registry's requirements name every tool's services; these tools reach only the ones above.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, params: unknown) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result, withoutUnreachedServices)

const reportStatus = (params: unknown) =>
	Effect.gen(function* () {
		const result = yield* call("onboarding_status_update", params)
		if (Result.isFailure(result)) return yield* Effect.die(result.failure)
		return {
			text: Arr.join(
				Arr.map(result.success.content, (part) => part.text),
				"\n",
			),
			output: Schema.decodeUnknownSync(OnboardingStatusUpdateOutput)(result.success.structuredContent),
		}
	})

it.effect("onboarding_status_update", () =>
	Effect.gen(function* () {
		// lets an analyst report their own run: it changes only their state
		yield* Effect.gen(function* () {
			yield* (yield* OnboardingAgentRunService).start(owner, "handoff-hash-analyst")
			const { output } = yield* reportStatus({ stage: "connect_agent", status: "completed" })
			expect(output.outcome).toBe("reported")
		}).pipe(Effect.provide(layer({ role: "org:analyst" })))

		// tells the agent to stop reporting once the run is closed
		yield* Effect.gen(function* () {
			yield* (yield* OnboardingAgentRunService).start(owner, "handoff-hash-2")
			yield* reportStatus({ stage: "prepare_production", status: "completed", run_status: "completed" })
			const { output, text } = yield* reportStatus({ stage: "connect_agent", status: "active" })
			expect(output.outcome).toBe("closed")
			expect(text).toContain("Stop sending status updates")
		}).pipe(Effect.provide(layer()))

		// refuses a service name the dashboard could not show safely
		yield* Effect.gen(function* () {
			yield* (yield* OnboardingAgentRunService).start(owner, "handoff-hash-names")
			const result = yield* call("onboarding_status_update", {
				stage: "instrument_app",
				status: "active",
				services: ["api\u202e"],
			})
			expect(Result.isFailure(result)).toBe(true)
		}).pipe(Effect.provide(layer()))

		// refuses a trace id that is not 32 lowercase hex characters
		yield* Effect.gen(function* () {
			yield* (yield* OnboardingAgentRunService).start(owner, "handoff-hash-3")
			const result = yield* call("onboarding_status_update", {
				stage: "send_verification",
				status: "completed",
				trace_id: "4BF92F3577B34DA6",
			})
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpInvalidInputError",
					parameter: "trace_id",
				})
			}
		}).pipe(Effect.provide(layer()))

		// is refused to a read-only key
		yield* Effect.gen(function* () {
			const result = yield* call("onboarding_status_update", {
				stage: "connect_agent",
				status: "active",
			})
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_scope",
				})
			}
		}).pipe(Effect.provide(layer({ readOnly: true })))
	}),
)

it.effect("get_ingest_setup", () =>
	Effect.gen(function* () {
		// returns the region's endpoint and the public key, never the private one
		yield* Effect.gen(function* () {
			const result = yield* call("get_ingest_setup", {})
			expect(Result.isSuccess(result)).toBe(true)
			if (Result.isSuccess(result)) {
				const output = Schema.decodeUnknownSync(GetIngestSetupOutput)(
					result.success.structuredContent,
				)
				expect(output.ingestEndpoint).toBe("https://ingest.eu.maple.test")
				expect(output.publicIngestKey).toMatch(/^maple_pk_/)
				expect(output.ingestSettingsUrl).toBe("https://app.eu.maple.test/settings/ingestion")
				expect(output.setupGuideUrl).toBe("https://maple.dev/SKILL.md")
				expect(JSON.stringify(result.success)).not.toContain("maple_sk_")
				expect(result.success.content[0]?.text).toContain("list_services")
			}
		}).pipe(Effect.provide(layer()))

		// answers an analyst, who may read the public key over v2 as well
		yield* Effect.gen(function* () {
			const result = yield* call("get_ingest_setup", {})
			expect(Result.isSuccess(result)).toBe(true)
		}).pipe(Effect.provide(layer({ role: "org:analyst" })))

		// is refused to a read-only key, since it may create the org's ingest keys
		yield* Effect.gen(function* () {
			const result = yield* call("get_ingest_setup", {})
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_scope",
				})
			}
		}).pipe(Effect.provide(layer({ readOnly: true })))
	}),
)
