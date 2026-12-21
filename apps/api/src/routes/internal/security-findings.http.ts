import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, SecurityFindingsForbiddenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { SecurityFindingsService } from "@maple/backend-security/security/SecurityFindingsService"
import { SecurityFindingTicketService } from "@maple/backend-security/security/SecurityFindingTicketService"
import { Effect, Option } from "effect"

/** The caller's tenant, once they hold `security:manage`, as every Security Center read requires. */
const findingsTenant = Effect.tap(CurrentTenant.Context, (tenant) =>
	Policy.check(
		tenant.permissions,
		"security:manage",
		(denial) => new SecurityFindingsForbiddenError({ message: denial.message }),
	),
)

// The Security hub's All findings page. The service gates on the `securityPosture` rollout or a security plan.
export const HttpSecurityFindingsLive = HttpApiBuilder.group(
	MapleInternalApi,
	"securityFindings",
	(handlers) =>
		Effect.gen(function* () {
			const findings = yield* SecurityFindingsService
			const tickets = yield* SecurityFindingTicketService
			return handlers
				.handle("list", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const { read, tracked } = yield* findings.listWithTracking(tenant, payload)
						return {
							...read,
							findings: yield* tickets.refreshTickets(tenant, read.findings, tracked),
						}
					}),
				)
				.handle("linear", () => Effect.flatMap(findingsTenant, (tenant) => tickets.linear(tenant)))
				.handle("createLinearIssue", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const { ticket, created } = yield* tickets.createLinearIssue(tenant, payload)
						// Once per issue: a retry or second click that finds it on file records nothing.
						if (created) {
							yield* recordHttpAudit("security_finding.ticket_created", {
								metadata: {
									source: payload.source,
									findingKey: payload.findingKey,
									teamId: payload.teamId,
									identifier: ticket.identifier,
								},
							})
						}
						return ticket
					}).pipe(Effect.withSpan("HttpSecurityFindings.createLinearIssue")),
				)
				.handle("unlinkTicket", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const unlinked = yield* tickets.unlinkTicket(tenant, payload)
						if (unlinked) {
							yield* recordHttpAudit("security_finding.ticket_unlinked", {
								metadata: { source: payload.source, findingKey: payload.findingKey },
							})
						}
						return { unlinked }
					}).pipe(Effect.withSpan("HttpSecurityFindings.unlinkTicket")),
				)
				.handle("setTracking", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* findingsTenant
						const saved = yield* findings.setTracking(tenant, payload)
						yield* recordHttpAudit("security_finding.triaged", {
							metadata: {
								source: payload.source,
								findingKey: payload.findingKey,
								...Option.match(Option.fromUndefinedOr(payload.owner), {
									onNone: () => undefined,
									onSome: (owner) => ({ owner }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.dueAt), {
									onNone: () => undefined,
									onSome: (dueAt) => ({ dueAt }),
								}),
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
