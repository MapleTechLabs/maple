import { describe, expect, it } from "vitest"
import {
	ApiSchemaErrors,
	ApiUnexpectedErrors,
	ComplianceApiGroup,
	ComplianceControlsResponse,
	ComplianceDisabledError,
	ComplianceFrameworkSummary,
	ComplianceSummaryResponse,
	CurrentTenant,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import type { ComplianceFrameworkId } from "@maple/domain/compliance"
import * as Policy from "@maple/domain/policy"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { ApiErrorBoundaryLive } from "@maple/backend/http/error-boundary"
import { ComplianceService } from "@maple/backend/services/compliance/ComplianceService"
import { HttpComplianceLive } from "./compliance.http"

class ComplianceOnlyApi extends HttpApi.make("MapleInternalApi")
	.add(ComplianceApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const ORG_ID = Schema.decodeSync(OrgId)("org_compliance_route")
const USER_ID = Schema.decodeSync(UserId)("user_compliance_route")

const framework = (id: ComplianceFrameworkId) =>
	new ComplianceFrameworkSummary({
		id,
		name: id,
		version: "v",
		description: "d",
		passing: 0,
		failing: 0,
		noEvidence: 0,
		unknown: 0,
		notCovered: 0,
		total: 0,
	})

const callAs = async (role: string, path: string, options: { readonly rolledOut?: boolean } = {}) => {
	const asked: Array<string> = []
	const gate = (orgId: string) =>
		Effect.suspend(() => {
			asked.push(orgId)
			return options.rolledOut === false
				? Effect.fail(
						new ComplianceDisabledError({
							message: "Compliance is not enabled for this organization.",
						}),
					)
				: Effect.void
		})
	const services = Layer.mergeAll(
		Layer.succeed(ComplianceService, {
			summary: (tenant) =>
				gate(tenant.orgId).pipe(
					Effect.as(
						new ComplianceSummaryResponse({
							frameworks: [],
							coverage: [],
							unavailable: [],
							cisEvidence: "found",
							evaluatedAt: 1,
						}),
					),
				),
			controls: (tenant, id) =>
				gate(tenant.orgId).pipe(
					Effect.as(
						new ComplianceControlsResponse({
							framework: framework(id),
							controls: [],
							unavailable: [],
							cisEvidence: "found",
							evaluatedAt: 1,
						}),
					),
				),
			exportCsv: (tenant, id) => gate(tenant.orgId).pipe(Effect.as(`Framework\r\n${id}\r\n`)),
		}),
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
							permissions: Policy.grantsOf([role]),
							authMode: "clerk",
						}),
					),
			}),
		),
	)
	const routes = HttpApiBuilder.layer(ComplianceOnlyApi).pipe(
		Layer.provide(HttpComplianceLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provide(services),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const response = await handler(
		new Request(`http://maple.test/internal/compliance${path}`, {
			headers: { authorization: "Bearer test-token" },
		}),
		Context.empty(),
	)
	const body = await response.text()
	await dispose()
	return { status: response.status, contentType: response.headers.get("content-type"), body, asked }
}

describe("/internal/compliance", () => {
	it("answers engineers and admins for their own org", async () => {
		for (const role of ["org:engineer", "org:admin"]) {
			const answer = await callAs(role, "/summary")
			expect([answer.status, answer.asked]).toEqual([200, [ORG_ID]])
		}
	})

	it("refuses members and analysts before reading anything", async () => {
		for (const path of ["/summary", "/controls?framework=soc2", "/controls.csv?framework=soc2"]) {
			for (const role of ["org:member", "org:analyst"]) {
				const answer = await callAs(role, path)
				expect([path, role, answer.status, answer.asked]).toEqual([path, role, 403, []])
			}
		}
	})

	it("refuses an org outside the securityPosture rollout", async () => {
		const answer = await callAs("org:admin", "/controls?framework=soc2", { rolledOut: false })
		expect(answer.status).toBe(403)
		expect(answer.body).toContain("ComplianceDisabledError")
	})

	it("rejects a framework it does not know as a bad request", async () => {
		const answer = await callAs("org:admin", "/controls?framework=pci")
		expect([answer.status, answer.asked]).toEqual([400, []])
	})

	it("serves the export as CSV", async () => {
		const answer = await callAs("org:admin", "/controls.csv?framework=cis_aws")
		expect(answer.status).toBe(200)
		expect(answer.contentType).toContain("text/csv")
		expect(answer.body).toBe("Framework\r\ncis_aws\r\n")
	})
})
