import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "vitest"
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
import { Context, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend/http/error-boundary"
import { CloudSecurityStore } from "@maple/backend/services/cloud-security/CloudSecurityStore"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "@maple/backend/services/device-security/DeviceSecurityService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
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

/** The real service and its rollout gate; every source it could read answers empty. */
const makeHarness = (securityPosture: boolean, role = "org:engineer") => {
	const asked: Array<SecurityFindingsListRequest> = []
	const service = Layer.effect(SecurityFindingsService, SecurityFindingsService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrganizationFeatureFlagsService.fixed({
					...ENABLED_ORGANIZATION_FEATURE_FLAGS,
					securityPosture,
				}),
				Layer.mock(SecurityAuditStore)({ forOrg: () => unusedOrgStore }),
				Layer.mock(DependencyScanReader)({}),
				Layer.mock(RuntimeReleaseCatalog)({}),
				Layer.mock(RuntimeAdvisoryCatalog)({}),
				Layer.succeed(WarehouseQueryService, makeWarehouseServiceStub()),
				Layer.mock(CloudSecurityStore)({
					orgServiceStates: () => Effect.succeed([]),
					listFindings: (_orgId, filters) =>
						Effect.sync(() => {
							asked.push({ status: filters.status === "active" ? "open" : "all" })
							return { rows: [], hasMore: false }
						}),
				}),
				Layer.mock(DeviceSecurityService)({}),
			),
		),
	)
	const services = Layer.mergeAll(
		service,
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
	const list = async (body: unknown) => {
		const response = await handler(
			new Request("http://maple.test/internal/security-findings/list", {
				method: "POST",
				headers: { authorization: "Bearer test-token", "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			Context.empty(),
		)
		return { status: response.status, body: await response.json() }
	}
	return { list, asked, dispose }
}

describe("POST /internal/security-findings/list", () => {
	it("reads the sources asked for once the org is in the rollout", async () => {
		const harness = makeHarness(true)
		const response = await harness.list({ sources: ["cloud"] })
		expect(response.status).toBe(200)
		expect(response.body).toMatchObject({
			findings: [],
			total: 0,
			nextOffset: null,
			sources: [{ source: "cloud", state: "not_connected", matched: 0 }],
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
