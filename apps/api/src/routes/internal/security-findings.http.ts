import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, SecurityFindingsForbiddenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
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
			return handlers
				.handle("list", ({ payload }) =>
					Effect.flatMap(findingsTenant, (tenant) => findings.list(tenant, payload)),
				)
				.handle("setTracking", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const saved = yield* findings.setTracking(tenant, payload)
						yield* recordHttpAudit("security_finding.triaged", {
							metadata: {
								source: payload.source,
								findingKey: payload.findingKey,
								...(payload.owner !== undefined && { owner: payload.owner }),
								...(payload.dueAt !== undefined && { dueAt: payload.dueAt }),
							},
						})
						return saved
					}).pipe(Effect.withSpan("HttpSecurityFindings.setTracking")),
				)
				.handle("owners", () => Effect.flatMap(findingsTenant, (tenant) => findings.owners(tenant)))
				.handle("policy", () => Effect.flatMap(findingsTenant, (tenant) => findings.policy(tenant)))
				.handle("updatePolicy", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const saved = yield* findings.updatePolicy(tenant, payload)
						yield* recordHttpAudit("security_finding_policy.updated", {
							metadata: {
								...saved.dueDays,
								overdueDestinationIds: saved.overdueDestinationIds,
							},
						})
						return saved
					}).pipe(Effect.withSpan("HttpSecurityFindings.updatePolicy")),
				)
		}),
)
