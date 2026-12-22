import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi } from "@maple/domain/http"
import { SetupEmailService } from "@maple/backend-core/onboarding/SetupEmailService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { Effect } from "effect"

export const HttpSetupEmailLive = HttpApiBuilder.group(MapleInternalApi, "setupEmail", (handlers) =>
	Effect.gen(function* () {
		const organizations = yield* OrganizationService
		const setupEmail = yield* SetupEmailService

		return handlers.handle("send", () =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// The name only reads better in the subject: an unreadable org still gets its email.
				const orgName = yield* organizations.retrieve(tenant.orgId).pipe(
					Effect.map((org) => org.name || "your organization"),
					Effect.orElseSucceed(() => "your organization"),
				)
				return yield* setupEmail.send(tenant.orgId, tenant.userId, orgName)
			}),
		)
	}),
)
