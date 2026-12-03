import { OrgBrandService } from "@maple/backend/services/org/OrgBrandService"
import * as Policy from "@maple/domain/policy"
import { afterEach, describe, expect, it } from "vitest"
import type { CloudSecurityFindingRow } from "@maple/db/tables"
import { AwsAccountId, AwsConnectionId, AwsRegion } from "@maple/primitives"
import { compiledQueryOf } from "@maple/query-engine/execution"
import {
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	CurrentTenant,
	OrgId,
	RoleName,
	SecurityFindingsApiGroup,
	type SecurityFindingsListRequest,
	UserId,
} from "@maple/domain/http"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { Array as Arr, ConfigProvider, Context, Effect, Layer, Order, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend/http/error-boundary"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend/services/audit/AuditLogService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { SecurityFindingTrackingStore } from "@maple/backend/services/security/SecurityFindingTrackingStore"
import { SecurityFindingTicketService } from "@maple/backend/services/security/SecurityFindingTicketService"
import { LinearIssueService } from "@maple/backend/services/integrations/linear/LinearIssues"
import { LinearOAuthService } from "@maple/backend/services/auth/LinearOAuthService"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { CloudSecurityStore } from "@maple/backend/services/cloud-security/CloudSecurityStore"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "@maple/backend/services/device-security/DeviceSecurityService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SecurityProductAccess } from "@maple/backend/services/security/SecurityProductAccess"
import {
	type SecurityAuditOrgStore,
	SecurityAuditStore,
} from "@maple/backend/services/security-audit/SecurityAuditStore"
import { RuntimeAdvisoryCatalog } from "@maple/backend/services/security/RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "@maple/backend/services/security/RuntimeReleaseCatalog"
import { SecurityFindingsService } from "@maple/backend/services/security/SecurityFindingsService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { HttpSecurityFindingsLive } from "./security-findings.http"

class SecurityFindingsOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(SecurityFindingsApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG_ID = Schema.decodeSync(OrgId)("org_findings_route")
const USER_ID = Schema.decodeSync(UserId)("user_findings_route")
const asFailure = Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))

/** An org store whose every member fails as unimplemented: these requests never read code findings. */
class UnusedOrgStore extends Context.Service<UnusedOrgStore, SecurityAuditOrgStore>()(
	"test/UnusedOrgStore",
) {}
const unusedOrgStore = Effect.runSync(
	Effect.service(UnusedOrgStore).pipe(Effect.provide(Layer.mock(UnusedOrgStore)({}))),
)

const CONNECTION_ID = Schema.decodeSync(AwsConnectionId)("5ec0a0d1-0000-4000-8000-0000000000aa")
/** The one finding the org has, so tracking writes find it. */
const CLOUD_ROW: CloudSecurityFindingRow = {
	orgId: ORG_ID,
	provider: "aws",
	connectionId: CONNECTION_ID,
	awsConnectionId: CONNECTION_ID,
	gcpConnectorId: null,
	accountId: Schema.decodeSync(AwsAccountId)("111111111111"),
	region: Schema.decodeSync(AwsRegion)("us-east-1"),
	source: "guardduty",
	findingId: "f-1",
	type: "UnauthorizedAccess:EC2/SSHBruteForce",
	title: "SSH brute force",
	description: "An EC2 instance is being probed.",
	severity: "high",
	status: "active",
	resourceType: "Instance",
	resourceId: "i-0abc",
	resourceName: null,
	occurrences: 1,
	firstSeenAt: 1_000,
	lastSeenAt: 2_000,
	providerUpdatedAt: 2_000,
	closedAt: null,
	detail: null,
	syncedAt: 2_000,
	securityControlId: null,
	relatedRequirements: [],
	complianceStatus: null,
}

/** The real service and its rollout gate; every source it could read answers empty. */
const makeHarness = (securityPosture: boolean, role = "org:engineer", linearFiles = false) => {
	const asked: Array<SecurityFindingsListRequest> = []
	// One database for the findings and ticket services: the same layer object is built once.
	const trackingLayer = Layer.mergeAll(SecurityFindingTrackingStore.layer, ErrorActorsService.layer).pipe(
		Layer.provide(createTestDb(trackedDbs).layer),
	)
	const findingsService = Layer.effect(SecurityFindingsService, SecurityFindingsService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				SecurityProductAccess.withPlans().pipe(
					Layer.provideMerge(
						OrganizationFeatureFlagsService.fixed({
							...ENABLED_ORGANIZATION_FEATURE_FLAGS,
							securityPosture,
						}),
					),
				),
				Layer.mock(SecurityAuditStore)({ forOrg: () => unusedOrgStore }),
				Layer.mock(DependencyScanReader)({}),
				Layer.mock(RuntimeReleaseCatalog)({}),
				Layer.mock(RuntimeAdvisoryCatalog)({}),
				Layer.succeed(
					WarehouseQueryService,
					makeWarehouseServiceStub({
						compiledQuery: (_tenant, compiled) =>
							compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
					}),
				),
				Layer.mock(CloudSecurityStore)({
					orgServiceStates: () => Effect.succeed([]),
					listFindings: (_orgId, filters) =>
						Effect.sync(() => {
							asked.push({ status: filters.status === "active" ? "open" : "all" })
							return { rows: filters.status === "active" ? [CLOUD_ROW] : [], hasMore: false }
						}),
				}),
				Layer.mock(DeviceSecurityService)({}),
				trackingLayer,
				Layer.mock(OrgMembersService)({
					listMembers: () =>
						Effect.succeed([
							{ userId: "user_member", email: "ada@acme.test", name: "Ada", imageUrl: null },
						]),
					resolveMembers: (_orgId, userIds) =>
						Effect.succeed(
							Arr.map(userIds, (userId) => ({
								userId,
								email: "a@acme.test",
								name: null,
								imageUrl: null,
							})),
						),
				}),
			),
		),
	)
	// Linear is not connected unless `linearFiles`: then it files every issue asked for.
	const service = Layer.mergeAll(
		findingsService,
		Layer.effect(SecurityFindingTicketService, SecurityFindingTicketService.make).pipe(
			Layer.provide(
				Layer.mergeAll(
					findingsService,
					trackingLayer,
					OrgBrandService.fixed("maple"),
					Layer.mock(LinearIssueService)(
						linearFiles
							? {
									createIssue: (_orgId, draft) =>
										Effect.succeed({
											id: draft.id,
											identifier: "SEC-7",
											url: "https://linear.app/acme/issue/SEC-7",
											stateName: "Todo",
											stateType: "unstarted",
										}),
								}
							: {},
					),
					Layer.mock(LinearOAuthService)({ getStatus: () => Effect.succeed({ connected: false }) }),
					Env.layer.pipe(
						Layer.provide(
							ConfigProvider.layer(
								ConfigProvider.fromUnknown({
									TINYBIRD_HOST: "https://api.tinybird.co",
									TINYBIRD_TOKEN: "test-token",
									MAPLE_AUTH_MODE: "self_hosted",
									MAPLE_ROOT_PASSWORD: "test-root-password",
									MAPLE_DEFAULT_ORG_ID: "default",
									MAPLE_APP_BASE_URL: "https://app.maple.test",
									MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
									MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
								}),
							),
						),
					),
				),
			),
		),
	)
	const auditLog = makeMemoryAuditLog()
	const services = Layer.mergeAll(
		service,
		Layer.succeed(AuditLogService, auditLog),
		Layer.succeed(
			CurrentTenant.SessionAuthorization,
			CurrentTenant.SessionAuthorization.of({
				bearer: (httpEffect) =>
					Effect.provideService(
						httpEffect,
						CurrentTenant.Context,
						new CurrentTenant.TenantSchema({
							orgId: ORG_ID,
							userId: USER_ID,
							roles: [Schema.decodeSync(RoleName)(role)],
							permissions: Policy.grantsOf([Schema.decodeSync(RoleName)(role)]),
							authMode: "clerk",
						}),
					),
			}),
		),
	)
	const routes = HttpApiBuilder.layer(SecurityFindingsOnlyApi).pipe(
		Layer.provide(HttpSecurityFindingsLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provide(services),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test/internal/security-findings${path}`, {
				method,
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
			Context.make(AuditLogService, auditLog),
		)
		return { status: response.status, body: await response.json() }
	}
	const list = (body: unknown) => call("POST", "/list", body)
	const audited = async () =>
		Arr.map(await Effect.runPromise(auditLog.list(ORG_ID, { limit: 50, offset: 0 })), (entry) => ({
			action: entry.action,
			metadata: entry.metadata,
		}))
	return { list, call, audited, asked, dispose }
}

describe("POST /internal/security-findings/list", () => {
	it("reads the sources asked for once the org is in the rollout", async () => {
		const harness = makeHarness(true)
		const response = await harness.list({ sources: ["cloud"] })
		expect(response.status).toBe(200)
		expect(response.body).toMatchObject({
			findings: [{ source: "cloud", findingKey: `${CONNECTION_ID}:us-east-1:guardduty:f-1` }],
			total: 1,
			nextOffset: null,
			sources: [{ source: "cloud", state: "findings", matched: 1 }],
		})
		expect(harness.asked).toEqual([{ status: "open" }])
		await harness.dispose()
	})

	it("answers 403 with the disabled error for an org outside the securityPosture rollout", async () => {
		const harness = makeHarness(false)
		const response = await harness.list({ sources: ["cloud"] })
		expect(response.status).toBe(403)
		expect(asFailure(response.body)._tag).toBe("@maple/http/errors/SecurityPostureDisabledError")
		expect(harness.asked).toEqual([])
		await harness.dispose()
	})

	it("refuses members and analysts, as the rest of the Security Center does", async () => {
		await Effect.runPromise(
			Effect.forEach(["org:member", "org:analyst"], (role) =>
				Effect.promise(async () => {
					const harness = makeHarness(true, role)
					const response = await harness.list({ sources: ["cloud"] })
					expect(response.status).toBe(403)
					expect(asFailure(response.body)._tag).toBe(
						"@maple/http/errors/SecurityFindingsForbiddenError",
					)
					expect(harness.asked).toEqual([])
					await harness.dispose()
				}),
			),
		)
	})

	it("refuses an unknown source, severity or an oversized page before any read", async () => {
		const harness = makeHarness(true)
		expect((await harness.list({ sources: ["laptops"] })).status).toBe(400)
		expect((await harness.list({ severity: "urgent" })).status).toBe(400)
		expect((await harness.list({ limit: 1000 })).status).toBe(400)
		expect(harness.asked).toEqual([])
		await harness.dispose()
	})
})

describe("owners, due dates and the due-date policy", () => {
	const ref = { source: "cloud", findingKey: `${CONNECTION_ID}:us-east-1:guardduty:f-1` }

	it("sets an owner and due date and records it in the audit trail", async () => {
		const harness = makeHarness(true)
		const response = await harness.call("POST", "/tracking", {
			...ref,
			owner: USER_ID,
			dueAt: 1_800_000_000_000,
		})
		expect(response.status).toBe(200)
		expect(response.body).toMatchObject({ ...ref, owner: { userId: USER_ID }, dueAt: 1_800_000_000_000 })
		expect(await harness.audited()).toEqual([
			{
				action: "security_finding.triaged",
				metadata: { ...ref, owner: USER_ID, dueAt: 1_800_000_000_000 },
			},
		])
		await harness.dispose()
	})

	it("lists the members who can own findings", async () => {
		const harness = makeHarness(true)
		const response = await harness.call("GET", "/owners")
		expect(response.status).toBe(200)
		expect(response.body).toEqual({
			owners: [{ userId: "user_member", name: "Ada", email: "ada@acme.test" }],
		})
		await harness.dispose()
	})

	it("reads the default policy and saves an edited one", async () => {
		const harness = makeHarness(true)
		const read = await harness.call("GET", "/policy")
		expect(read.body).toEqual({
			dueDays: { critical: 7, high: 30, medium: 90, low: 180 },
			overdueDestinationIds: [],
		})
		const next = { dueDays: { critical: 3, high: 14, medium: 60, low: 120 }, overdueDestinationIds: [] }
		expect((await harness.call("PUT", "/policy", next)).body).toEqual(next)
		expect((await harness.call("GET", "/policy")).body).toEqual(next)
		expect(Arr.map(await harness.audited(), (entry) => entry.action)).toEqual([
			"security_finding_policy.updated",
		])
		await harness.dispose()
	})

	it("refuses to track a finding the org does not have, and records nothing", async () => {
		const harness = makeHarness(true)
		const response = await harness.call("POST", "/tracking", {
			source: "cloud",
			findingKey: "junk",
			dueAt: 1_800_000_000_000,
		})
		expect(response.status).toBe(404)
		expect(asFailure(response.body)._tag).toBe("@maple/http/errors/SecurityFindingNotFoundError")
		expect(await harness.audited()).toEqual([])
		await harness.dispose()
	})

	it("refuses a due date or policy outside its bounds", async () => {
		const harness = makeHarness(true)
		expect((await harness.call("POST", "/tracking", { ...ref, dueAt: 5 })).status).toBe(400)
		const zero = { dueDays: { critical: 0, high: 30, medium: 90, low: 180 }, overdueDestinationIds: [] }
		expect((await harness.call("PUT", "/policy", zero)).status).toBe(400)
		expect(await harness.audited()).toEqual([])
		await harness.dispose()
	})

	it("refuses writes from members without security:manage", async () => {
		const harness = makeHarness(true, "org:member")
		const set = await harness.call("POST", "/tracking", { ...ref, owner: null })
		expect(set.status).toBe(403)
		expect(asFailure(set.body)._tag).toBe("@maple/http/errors/SecurityFindingsForbiddenError")
		const policy = await harness.call("PUT", "/policy", {
			dueDays: { critical: 7, high: 30, medium: 90, low: 180 },
			overdueDestinationIds: [],
		})
		expect(policy.status).toBe(403)
		expect(await harness.audited()).toEqual([])
		await harness.dispose()
	})
})

describe("Linear issues from findings", () => {
	const ref = { source: "cloud", findingKey: "conn:us-east-1:guardduty:f-1" }

	it("says Linear is not connected, so the page can lead to connecting it", async () => {
		const harness = makeHarness(true)
		const response = await harness.call("GET", "/linear")
		expect(response.status).toBe(200)
		expect(response.body).toEqual({ connected: false, teams: [], defaultTeamId: null })
		await harness.dispose()
	})

	it("refuses an issue for a finding that is not in the list, and records nothing", async () => {
		const harness = makeHarness(true)
		const response = await harness.call("POST", "/tickets/linear", { ...ref, teamId: "team_1" })
		expect(response.status).toBe(404)
		expect(asFailure(response.body)._tag).toBe("@maple/http/errors/SecurityFindingNotFoundError")
		expect(await harness.audited()).toEqual([])
		await harness.dispose()
	})

	it("refuses members without security:manage", async () => {
		const harness = makeHarness(true, "org:member")
		const response = await harness.call("POST", "/tickets/linear", { ...ref, teamId: "team_1" })
		expect(response.status).toBe(403)
		expect((await harness.call("GET", "/linear")).status).toBe(403)
		await harness.dispose()
	})

	it("records a filed issue once, and an unlink once", async () => {
		const harness = makeHarness(true, "org:engineer", true)
		const found = { source: "cloud", findingKey: `${CONNECTION_ID}:us-east-1:guardduty:f-1` }
		const first = await harness.call("POST", "/tickets/linear", { ...found, teamId: "team_1" })
		expect(first.status).toBe(200)
		expect((await harness.call("POST", "/tickets/linear", { ...found, teamId: "team_1" })).status).toBe(
			200,
		)
		expect((await harness.call("POST", "/tickets/unlink", found)).body).toEqual({ unlinked: true })
		expect((await harness.call("POST", "/tickets/unlink", found)).body).toEqual({ unlinked: false })
		expect(
			Arr.sort(
				Arr.map(await harness.audited(), (entry) => entry.action),
				Order.String,
			),
		).toEqual(["security_finding.ticket_created", "security_finding.ticket_unlinked"])
		await harness.dispose()
	})

	it("refuses an unlink from members without security:manage", async () => {
		const harness = makeHarness(true, "org:member")
		expect((await harness.call("POST", "/tickets/unlink", ref)).status).toBe(403)
		await harness.dispose()
	})
})
