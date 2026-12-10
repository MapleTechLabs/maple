import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, IntegrationsForbiddenError, MapleInternalApi } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { ComplianceService } from "@maple/backend/services/compliance/ComplianceService"
import { Effect } from "effect"

// The Security hub's Compliance page. It lists finding titles from every security source, so it
// is for those who hold `security:manage`, as every Security Center read.
export const HttpComplianceLive = HttpApiBuilder.group(MapleInternalApi, "compliance", (handlers) =>
	Effect.gen(function* () {
		const compliance = yield* ComplianceService
		const authorized = Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			yield* Policy.check(
				tenant.permissions,
				"security:manage",
				(denial) => new IntegrationsForbiddenError({ message: denial.message }),
			)
			return tenant
		})
		return handlers
			.handle("summary", () => Effect.flatMap(authorized, (tenant) => compliance.summary(tenant)))
			.handle("controls", ({ query }) =>
				Effect.flatMap(authorized, (tenant) => compliance.controls(tenant, query.framework)),
			)
			.handle("exportCsv", ({ query }) =>
				Effect.flatMap(authorized, (tenant) => compliance.exportCsv(tenant, query.framework)),
			)
	}),
)
