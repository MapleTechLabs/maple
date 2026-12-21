import { expect, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Layer, ManagedRuntime, Option, Schema, Array as Arr } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2, V2OnboardingChecklist } from "@maple/domain/http/v2"
import {
	type OnboardingChecklistEvaluation,
	OnboardingRewardNotClaimableError,
} from "@maple/domain/onboarding-checklist"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { OnboardingChecklistService } from "@maple/backend-lifecycle/OnboardingChecklistService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2OnboardingChecklistLive, toV2OnboardingChecklist } from "./onboarding-checklist.http"
import { ApiV2RateLimiterAllowAllLayer, makeWarehouseServiceStub } from "./v2-test-support"

/**
 * Wire-contract tests for `/v2/onboarding/checklist`. The step rules live in
 * packages/domain and the fan-out in packages/backend; what matters here is the shape
 * a client sees, the admin gate on the claim, and that a refusal comes back as the
 * 409 envelope rather than a 500.
 */

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_checklist_e2e")
const USER = Schema.decodeSync(UserId)("user_checklist_e2e")

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3512",
			MCP_PORT: "3513",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const report = (status: OnboardingChecklistEvaluation["status"]): OnboardingChecklistEvaluation => ({
	status,
	deadlineAtMs: Date.parse("2026-07-28T12:00:00.000Z"),
	claimedAtMs: status === "claimed" ? Date.parse("2026-07-27T18:00:00.000Z") : null,
	steps: [
		{ id: "send_telemetry", completed: true, optional: false },
		{ id: "connect_github", completed: true, optional: false },
		{ id: "create_alert_rule", completed: status !== "in_progress", optional: false },
		{ id: "connect_mcp_agent", completed: status !== "in_progress", optional: false },
		{ id: "invite_teammate", completed: false, optional: true },
		{ id: "join_slack_channel", completed: false, optional: true },
	],
	completedCount: status === "in_progress" ? 2 : 4,
	totalCount: 4,
})

const makeHarness = (status: OnboardingChecklistEvaluation["status"]) => {
	const testDb = freshDb()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const warehouseLive = Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub({}))
	const claims: Array<string> = []

	const checklistStub = Layer.succeed(OnboardingChecklistService, {
		read: () => Effect.succeed(report(status)),
		claim: (tenant) =>
			Effect.suspend(() => {
				claims.push(tenant.userId)
				return status === "claimable" || status === "claimed"
					? Effect.succeed({ report: report("claimed"), newlyClaimed: status === "claimable" })
					: Effect.fail(
							new OnboardingRewardNotClaimableError({
								message: "Finish every step of the checklist before claiming the reward.",
								reason: status === "expired" ? "expired" : "incomplete",
							}),
						)
			}),
	})

	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.onboardingChecklist),
	).pipe(
		Layer.provide(HttpV2OnboardingChecklistLive.pipe(Layer.provide(checklistStub))),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(warehouseLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)

	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (method: "GET" | "POST", path: string, token?: string) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length > 0 ? JSON.parse(text) : null }
	}

	const bootstrapKey = (options: { readonly member?: boolean } = {}) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "checklist-test",
					// Roles are pinned by metadata, the way the CLI login mints member credentials.
					...(options.member
						? {
								metadataJson: {
									source: "maple_cli",
									roles: ["org:member"],
									deviceName: "laptop",
								},
							}
						: undefined),
				})
			}),
		)

	return {
		request,
		bootstrapKey,
		claims,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

it("GET /v2/onboarding/checklist", async () => {
	{
		// renders the checklist with every step's title and destination
		const harness = makeHarness("in_progress")
		try {
			const key = await harness.bootstrapKey()
			const { status, body } = await harness.request("GET", "/v2/onboarding/checklist", key.secret)
			expect(status).toBe(200)
			const checklist = Schema.decodeUnknownSync(V2OnboardingChecklist)(body)
			expect(checklist.status).toBe("in_progress")
			expect(checklist.reward_amount_usd).toBe(30)
			expect(checklist.deadline_at).toBe("2026-07-28T12:00:00.000Z")
			expect(checklist.completed_count).toBe(2)
			expect(Arr.map(checklist.steps, (step) => step.id)).toEqual([
				"send_telemetry",
				"connect_github",
				"create_alert_rule",
				"connect_mcp_agent",
				"invite_teammate",
				"join_slack_channel",
			])
			expect(checklist.steps.at(-1)?.href).toBe("/?support=slack_channel")
			expect(checklist.steps[1]).toEqual({
				object: "onboarding_checklist_step",
				id: "connect_github",
				title: "Connect GitHub",
				completed: true,
				href: "/sources/new?integration=github",
				optional: false,
			})
			expect(checklist.steps[4]?.optional).toBe(true)
		} finally {
			await harness.dispose()
		}
	}
	{
		// requires authentication
		const harness = makeHarness("in_progress")
		try {
			const { status } = await harness.request("GET", "/v2/onboarding/checklist")
			expect(status).toBe(401)
		} finally {
			await harness.dispose()
		}
	}
})

it("POST /v2/onboarding/checklist/claim", async () => {
	{
		// applies the credit for an admin and returns the claimed checklist
		const harness = makeHarness("claimable")
		try {
			const key = await harness.bootstrapKey()
			const { status, body } = await harness.request(
				"POST",
				"/v2/onboarding/checklist/claim",
				key.secret,
			)
			expect(status, JSON.stringify(body)).toBe(200)
			expect(Schema.decodeUnknownSync(V2OnboardingChecklist)(body).status).toBe("claimed")
			expect(harness.claims).toEqual([USER])
		} finally {
			await harness.dispose()
		}
	}
	{
		// refuses a member before the service is even asked
		const harness = makeHarness("claimable")
		try {
			const key = await harness.bootstrapKey({ member: true })
			const { status, body } = await harness.request(
				"POST",
				"/v2/onboarding/checklist/claim",
				key.secret,
			)
			expect(status, JSON.stringify(body)).toBe(403)
			expect(body.error.code).toBe("insufficient_permissions")
			expect(harness.claims).toEqual([])
		} finally {
			await harness.dispose()
		}
	}
	{
		// answers a premature claim with the 409 envelope
		const harness = makeHarness("in_progress")
		try {
			const key = await harness.bootstrapKey()
			const { status, body } = await harness.request(
				"POST",
				"/v2/onboarding/checklist/claim",
				key.secret,
			)
			expect(status, JSON.stringify(body)).toBe(409)
			expect(body.error.code).toBe("onboarding_reward_not_claimable")
			expect(body.error._tag).toBe("@maple/http/errors/OnboardingRewardNotClaimableError")
			// The envelope carries the human sentence, which is what the panel shows.
			expect(body.error.message).toMatch(/Finish every step/)
		} finally {
			await harness.dispose()
		}
	}
})

it("toV2OnboardingChecklist labels create_alert_rule by completion branch", () => {
	const base = report("claimable")
	const manual = Option.getOrUndefined(
		Arr.findFirst(toV2OnboardingChecklist(base).steps, (step) => step.id === "create_alert_rule"),
	)
	expect(manual).toMatchObject({
		completed: true,
		title: "Create an alert with a destination",
		href: "/alerts",
	})
	const viaAi = Option.getOrUndefined(
		Arr.findFirst(
			toV2OnboardingChecklist({
				...base,
				steps: Arr.map(base.steps, (step) =>
					step.id === "create_alert_rule" ? { ...step, completedViaSmartAlerts: true } : step,
				),
			}).steps,
			(step) => step.id === "create_alert_rule",
		),
	)
	expect(viaAi).toMatchObject({
		completed: true,
		title: "Turn on Maple AI Alerts",
		href: "/alerts/smart",
	})
})
