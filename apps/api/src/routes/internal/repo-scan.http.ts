import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, RepoScanForbiddenError } from "@maple/domain/http"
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
				Effect.flatMap(repoScanTenant, (tenant) =>
					scans.updateFinding(tenant.orgId, tenant.userId, params.findingId, payload),
				),
			)
	}),
)
