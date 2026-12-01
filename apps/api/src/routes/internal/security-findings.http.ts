import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, SecurityFindingsForbiddenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityFindingsService } from "@maple/backend/services/security/SecurityFindingsService"
import { Effect } from "effect"

/** The caller's tenant, once they hold `security:manage`, as every Security Center read requires. */
const findingsTenant = Effect.tap(CurrentTenant.Context, (tenant) =>
	Policy.check(
		tenant.permissions,
		"security:manage",
		(denial) => new SecurityFindingsForbiddenError({ message: denial.message }),
	),
)

// The Security hub's All findings page. The service gates on the `securityPosture` rollout.
export const HttpSecurityFindingsLive = HttpApiBuilder.group(
	MapleInternalApi,
	"securityFindings",
	(handlers) =>
		Effect.gen(function* () {
			const findings = yield* SecurityFindingsService
			return handlers.handle("list", ({ payload }) =>
				Effect.flatMap(findingsTenant, (tenant) => findings.list(tenant, payload)),
			)
		}),
)
