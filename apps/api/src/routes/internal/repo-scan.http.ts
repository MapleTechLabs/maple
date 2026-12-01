import { HttpApiBuilder } from "effect/http-api"
import {
	CurrentTenant,
	MapleInternalApi,
	RepoScanForbiddenError,
	type RepoScanFindingUpdateRequest,
} from "@maple/domain/http"
import type { RepoScanFindingId } from "@maple/domain/repo-scan"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { RepoScanService } from "@maple/backend/services/repo-scan/RepoScanService"

/** The caller's tenant, once they hold `security:manage`. The rollout gate is the service's. */
export const repoScanTenant = Effect.tap(CurrentTenant.Context, (tenant) =>
	Policy.check(
		tenant.permissions,
		"security:manage",
		(denial) => new RepoScanForbiddenError({ message: denial.message }),
	),
)

/** Triage, then one audit entry with the finding, its repository and the change. */
export const triageRepoScanFinding = Effect.fn("HttpRepoScan.updateFinding")(function* (
	findingId: RepoScanFindingId,
	payload: RepoScanFindingUpdateRequest,
) {
	const tenant = yield* repoScanTenant
	const scans = yield* RepoScanService
	const { finding, previousStatus } = yield* scans.updateFinding(
		tenant.orgId,
		tenant.userId,
		findingId,
		payload,
	)
	yield* recordHttpAudit("repo_scan_finding.triaged", {
		metadata: {
			findingId: finding.id,
			kind: finding.kind,
			ruleId: finding.ruleId,
			repositoryId: finding.repositoryId,
			repository: finding.repositoryFullName,
			filePath: finding.filePath,
			from: previousStatus,
			to: finding.status,
			reason: payload.reason ?? null,
		},
	})
	return finding
})

export const HttpRepoScanLive = HttpApiBuilder.group(MapleInternalApi, "repoScan", (handlers) =>
	Effect.gen(function* () {
		const scans = yield* RepoScanService

		return handlers
			.handle("listRepositories", () =>
				Effect.flatMap(repoScanTenant, (tenant) => scans.listRepositories(tenant.orgId)),
			)
			.handle("scanRepository", ({ params }) =>
				Effect.flatMap(repoScanTenant, (tenant) =>
					scans.requestScan(tenant.orgId, params.repositoryId),
				),
			)
			.handle("listFindings", ({ query }) =>
				Effect.flatMap(repoScanTenant, (tenant) => scans.listFindings(tenant.orgId, query)),
			)
			.handle("updateFinding", ({ params, payload }) =>
				triageRepoScanFinding(params.findingId, payload).pipe(
					Effect.provideService(RepoScanService, scans),
				),
			)
	}),
)
