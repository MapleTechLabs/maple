import { OrgId } from "@maple/domain"
import { GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import { Schema, Array as Arr } from "effect"
import type { PageContext } from "../../contract"

export const orgId = Schema.decodeSync(OrgId)("org_acme")
export const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
export const NOW = Date.UTC(2026, 9, 1, 12)
export const window = { startTime: "2026-09-01 12:00:00", endTime: "2026-10-01 12:00:00" }
export const PAYMENTS = Schema.decodeSync(VcsRepositoryId)("00000c01-0000-4000-8000-000000000002")

export const githubStatusOf = (repositories: ReadonlyArray<{ name: string; reviewed: boolean }>) =>
	Schema.decodeUnknownSync(GithubIntegrationStatus)({
		connected: true,
		state: "connected",
		accountLogin: "acme-shop",
		accountType: "organization",
		repositorySelection: "selected",
		ciTracesEnabled: true,
		auditLogEnabled: true,
		repositoryDiscovery: null,
		repositories: Arr.map(repositories, (repo, index) => ({
			id: `00000c01-0000-4000-8000-00000000000${index + 1}`,
			fullName: `acme-shop/${repo.name}`,
			htmlUrl: `https://github.com/acme-shop/${repo.name}`,
			isPrivate: true,
			status: "active",
			syncStatus: "ready",
			lastSyncedAt: null,
			lastSyncError: null,
			trackedBranch: null,
			branches: [],
			prReviewEnabled: repo.reviewed,
		})),
	})

export const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)
