/** The code audit run tools' reads: org-scoped queries and a run's summary. */
import { DateTime, Number as Num, Effect } from "effect"
import type { SecurityAuditRunRow, SecurityAuditTargetRow } from "@maple/db/tables"
import type { TenantContext } from "@maple/domain/http"
import type { SecurityAuditRunSummary } from "@maple/domain/mcp-outputs"
import { aiCreditsUsd } from "@maple/domain/billing"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import {
	type SecurityAuditRunQueries,
	SecurityAuditRunReader,
} from "@maple/backend/services/security-audit/SecurityAuditRunReader"
import type { SecurityAuditRunFindingCounts } from "@maple/backend/services/security-audit/SecurityAuditStore"
import type { AreaGate } from "@maple/backend/services/security/findings/rows"

const isoOf = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/** Run queries once the org's audit is enabled. Its tools ask for `security:manage`. */
export type AuditAccess =
	| { readonly _tag: "read"; readonly store: SecurityAuditRunQueries }
	| Extract<AreaGate, { readonly _tag: "not_enabled" }>

export const auditAccess = (tenant: TenantContext) =>
	Effect.gen(function* () {
		const flags = yield* (yield* OrganizationFeatureFlagsService).flags(tenant.orgId)
		if (!flags.securityAudit) {
			return {
				_tag: "not_enabled",
				message: "The code security audit is not enabled for this organization.",
			} satisfies AuditAccess
		}
		return {
			_tag: "read",
			store: (yield* SecurityAuditRunReader).forOrg(tenant.orgId),
		} satisfies AuditAccess
	})

/** A run as the tools show it; `counts` is absent for a caller who may not read findings. */
export const runSummaryOf = (
	run: SecurityAuditRunRow,
	target: Pick<SecurityAuditTargetRow, "repository" | "branch"> | undefined,
	counts: SecurityAuditRunFindingCounts | undefined,
): SecurityAuditRunSummary => ({
	runId: run.id,
	repository: target?.repository ?? "(deleted target)",
	branch: target?.branch ?? "",
	kind: run.kind,
	status: run.status,
	sourceRef: run.sourceRef,
	startedAt: isoOf(run.startedAt),
	finishedAt: run.finishedAt === null ? null : isoOf(run.finishedAt),
	durationMinutes:
		run.finishedAt === null
			? null
			: Num.round(Num.divideUnsafe(Num.subtract(run.finishedAt, run.startedAt), 60_000), 0),
	stopReason: run.incompleteReason ?? run.error,
	agentInvocations: run.invocationsSpent,
	budget: run.budget,
	costUsd:
		run.costUsd === null
			? null
			: Num.divideUnsafe(
					Num.round(Num.multiply(Num.sum(aiCreditsUsd(run.costUsd), run.sandboxUsd), 100), 0),
					100,
				),
	findings:
		counts === undefined
			? null
			: {
					critical: counts.critical,
					high: counts.high,
					medium: counts.medium,
					low: counts.low,
					informational: counts.informational,
					leads: Num.sum(counts.unverified, counts.needsValidation),
					rejected: counts.rejected,
				},
})
