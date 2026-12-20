import {
	type GithubConnectionState,
	type VcsRepositoryDiscovery,
	IntegrationsValidationError,
	isInstallationProcessable,
	type OrgId,
	type VcsAccountType,
	type VcsInstallationId,
	type VcsRepoSelection,
	type VcsRepositoryId,
	type VcsRepoStatus,
	type VcsRepoSyncStatus,
	type VcsSyncJob,
} from "@maple/domain/http"
import { Clock, Context, Effect, Number as N, Option, Array as Arr } from "effect"
import {
	GITHUB_AUDIT_CATEGORIES,
	type GithubAuditCategoryChanges,
	type GithubAuditCategoryStates,
	githubAuditCategoryStates,
} from "@maple/domain/github-audit"
import type { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { BACKFILL_WINDOW_MS } from "@maple/backend/services/integrations/vcs/VcsSyncService"
import type { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { GITHUB_PROVIDER, asPersistence } from "./github-connection"

const DAY_MS = 86_400_000

interface GithubBranchStatus {
	readonly name: string
	readonly isDefault: boolean
}

interface GithubRepoStatus {
	readonly id: VcsRepositoryId
	readonly fullName: string
	readonly htmlUrl: string
	readonly isPrivate: boolean
	readonly status: VcsRepoStatus
	readonly syncStatus: VcsRepoSyncStatus
	readonly lastSyncedAt: number | null
	readonly lastSyncError: string | null
	/** The single branch this repo tracks (falls back to its default branch). */
	readonly trackedBranch: string | null
	readonly prReviewEnabled: boolean
	/** Pull requests opened on the repository in the last 7 days, review on or off. */
	readonly pullRequestsOpened7d: number
	/** All branch names the user can choose to track, for the picker. */
	readonly branches: ReadonlyArray<GithubBranchStatus>
}

export interface GithubConnectStatus {
	readonly connected: boolean
	readonly state: GithubConnectionState
	readonly accountLogin: string | null
	readonly accountType: VcsAccountType | null
	readonly repositorySelection: VcsRepoSelection | null
	readonly ciTracesEnabled: boolean
	readonly auditLogEnabled: boolean
	readonly auditCategories: GithubAuditCategoryStates
	readonly repositoryDiscovery: VcsRepositoryDiscovery | null
	readonly repositories: ReadonlyArray<GithubRepoStatus>
}

export const makeInstallationSettings = (
	repo: Context.Service.Shape<typeof VcsRepository>,
	queue: Context.Service.Shape<typeof VcsSyncQueue>,
) => {
	// Resolve an installation's repositories into the dashboard summary shape
	// (one branch query per repo, bounded-concurrent so status loads do not scale
	// with repo count). "all" scope: surface provider-removed repos too.
	const repositoriesOf = Effect.fn("GithubConnectService.repositoriesOf")(function* (installation: {
		readonly id: VcsInstallationId
		readonly orgId: OrgId
	}) {
		const now = yield* Clock.currentTimeMillis
		const [repos, opened] = yield* Effect.all([
			asPersistence(repo.listRepositoriesByInstallation(installation.id, "all")),
			asPersistence(
				repo.pullRequestsOpenedByRepository(
					installation.orgId,
					N.subtract(now, N.multiply(6, DAY_MS)),
				),
			),
		])
		return yield* Effect.forEach(
			repos,
			(r) =>
				Effect.gen(function* () {
					const branches = yield* asPersistence(repo.listBranchesByRepository(r.id))
					return {
						id: r.id,
						fullName: r.fullName,
						htmlUrl: r.htmlUrl,
						isPrivate: r.isPrivate,
						status: r.status,
						syncStatus: r.syncStatus,
						lastSyncedAt: r.lastSyncedAt,
						lastSyncError: r.lastSyncError,
						// Fall back to the default for a legacy row whose tracked branch
						// was never set, mirroring the sync engine's resolution.
						trackedBranch: r.trackedBranch ?? r.defaultBranch,
						prReviewEnabled: r.prReviewEnabled,
						pullRequestsOpened7d: opened.get(r.id) ?? 0,
						branches: Arr.map(branches, (b) => ({
							name: b.name,
							isDefault: b.isDefault,
						})),
					}
				}),
			// Below the request's Postgres pool (5), so a GitHub or Clerk call still gets a socket.
			{ concurrency: 4 },
		)
	})

	const getStatus = Effect.fn("GithubConnectService.getStatus")(function* (orgId: OrgId) {
		const allInstallations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
		const installations = Arr.filter(allInstallations, (i) => i.provider === GITHUB_PROVIDER)
		const active = Option.getOrUndefined(Arr.findFirst(installations, (i) => i.status === "active"))
		if (active) {
			const repositories = yield* repositoriesOf(active)
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.status.outcome": "ok",
				"vcs.status.state": "connected",
				"vcs.status.connected": true,
				"vcs.account.type": active.accountType,
				"vcs.repository.selection": active.repositorySelection,
				"vcs.repository.count": repositories.length,
			})
			return {
				connected: true,
				state: "connected",
				accountLogin: active.accountLogin,
				accountType: active.accountType,
				repositorySelection: active.repositorySelection,
				ciTracesEnabled: active.ciTracesEnabled,
				auditLogEnabled: active.auditLogEnabled,
				auditCategories: githubAuditCategoryStates(active.auditCategories),
				repositoryDiscovery: active.repositoryDiscovery,
				repositories,
			} satisfies GithubConnectStatus
		}

		// No active installation. Rather than reverting to the pristine "never
		// connected" screen (which makes a deactivated integration look deleted),
		// surface the most-recently-touched deactivated row so the dashboard can
		// explain it was uninstalled/suspended on GitHub and offer a reconnect.
		// Installation rows are never auto-deleted, so one is here whenever the org
		// has connected before. Its repos/commits are kept too — shown read-only.
		const deactivated = [...installations].sort((a, b) => N.subtract(b.updatedAt, a.updatedAt))[0]
		if (deactivated === undefined) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.status.outcome": "ok",
				"vcs.status.state": "not_connected",
				"vcs.status.connected": false,
			})
			return {
				connected: false,
				state: "not_connected",
				accountLogin: null,
				accountType: null,
				repositorySelection: null,
				ciTracesEnabled: true,
				auditLogEnabled: true,
				auditCategories: githubAuditCategoryStates({}),
				repositoryDiscovery: null,
				repositories: [],
			} satisfies GithubConnectStatus
		}

		const state = deactivated.status === "suspended" ? "suspended" : "disconnected"
		const repositories = yield* repositoriesOf(deactivated)
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.status.outcome": "ok",
			"vcs.status.state": state,
			"vcs.status.connected": false,
			"vcs.installation.status": deactivated.status,
			"vcs.account.type": deactivated.accountType,
			"vcs.repository.count": repositories.length,
		})
		return {
			connected: false,
			state,
			accountLogin: deactivated.accountLogin,
			accountType: deactivated.accountType,
			repositorySelection: deactivated.repositorySelection,
			ciTracesEnabled: deactivated.ciTracesEnabled,
			auditLogEnabled: deactivated.auditLogEnabled,
			auditCategories: githubAuditCategoryStates(deactivated.auditCategories),
			repositoryDiscovery: deactivated.repositoryDiscovery,
			repositories,
		} satisfies GithubConnectStatus
	})

	const disconnect = Effect.fn("GithubConnectService.disconnect")(function* (orgId: OrgId) {
		const installations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
		const targets = Arr.filter(installations, (i) => i.provider === GITHUB_PROVIDER)
		// Fully remove each installation and its repos/commits — a disconnect
		// must not strand the org's VCS data. Deleting the row (rather than only
		// flipping its status to "disconnected") also lets a later reconnect
		// re-sync cleanly: upsertInstallation never resets status on conflict, so
		// a lingering "disconnected" row would gate the reconnected installation
		// out of the sync engine.
		yield* Effect.forEach(targets, (i) => asPersistence(repo.purgeInstallation(orgId, i.id)), {
			discard: true,
		})
		const disconnected = targets.length > 0
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.disconnect.outcome": disconnected ? "disconnected" : "nothing_to_disconnect",
			"vcs.disconnect.installation_count": targets.length,
		})
		return { disconnected }
	})

	const deleteRepository = Effect.fn("GithubConnectService.deleteRepository")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		// Deletion is only for repos whose provider access was already removed
		// (the dashboard shows the button only on those). Enforce it server-side
		// too: purging an *active* repo is both wrong (active repos are managed
		// via GitHub access, not deleted) and futile — the next installation-sync
		// re-adds and re-backfills it. The lookup is org-scoped, so an id from
		// another tenant reads as absent and an absent repo is treated as
		// already-deleted (idempotent).
		const existing = yield* asPersistence(repo.getRepositoryById(orgId, repositoryId))
		if (Option.isNone(existing)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.delete_repository.outcome": "not_found",
				"vcs.delete_repository.reason": "absent for org — treated as idempotent delete",
			})
			return { deleted: false }
		}
		if (existing.value.status !== "removed") {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.delete_repository.outcome": "still_active_rejected",
				"vcs.delete_repository.reason": `repo status "${existing.value.status}" != "removed"`,
			})
			return yield* new IntegrationsValidationError({
				message:
					"This repository is still active. Remove its access in GitHub first — only repositories whose access was removed can be deleted from Maple.",
			})
		}
		const deleted = yield* asPersistence(repo.purgeRepository(orgId, repositoryId))
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.repository.id": repositoryId,
			"vcs.delete_repository.outcome": "deleted",
		})
		return { deleted }
	})

	const setTrackedBranch = Effect.fn("GithubConnectService.setTrackedBranch")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		trackedBranch: string,
	) {
		const existing = yield* asPersistence(repo.getRepositoryById(orgId, repositoryId))
		if (Option.isNone(existing)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "repository_not_found",
				"vcs.set_tracked_branch.reason": "absent for org",
			})
			return yield* new IntegrationsValidationError({ message: "Repository not found" })
		}
		const repository = existing.value
		if (repository.status !== "active") {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "repository_removed",
				"vcs.set_tracked_branch.reason": "repository access was removed on GitHub",
			})
			return yield* new IntegrationsValidationError({
				message:
					"This repository is no longer accessible to the GitHub installation. Grant access on GitHub before changing the tracked branch.",
			})
		}

		const installationOpt = yield* asPersistence(
			repo.getInstallationById(orgId, repository.installationId),
		)
		// Check the installation exists BEFORE wiping commits. If it's gone we
		// can't re-sync the new branch, so we'd leave the repo empty — reject instead.
		if (Option.isNone(installationOpt)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "installation_missing",
				"vcs.set_tracked_branch.reason":
					"installation row absent — refusing destructive branch change",
			})
			return yield* new IntegrationsValidationError({
				message:
					"This repository's GitHub installation is no longer connected. Reconnect GitHub before changing the tracked branch.",
			})
		}
		const installation = installationOpt.value
		if (!isInstallationProcessable(installation)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "installation_suspended",
				"vcs.set_tracked_branch.reason": "installation not processable (suspended)",
			})
			return yield* new IntegrationsValidationError({
				message:
					"This integration is suspended. Reactivate it on GitHub before changing the tracked branch.",
			})
		}

		// The chosen branch must be one the repo actually knows about (the picker's
		// list), so we don't point the tracker at a non-existent ref.
		const branches = yield* asPersistence(repo.listBranchesByRepository(repositoryId))
		if (!Arr.some(branches, (b) => b.name === trackedBranch)) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "unknown_branch",
				"vcs.set_tracked_branch.reason": "requested branch not in repository's known branches",
			})
			return yield* new IntegrationsValidationError({
				message: `Branch "${trackedBranch}" is not a known branch of this repository.`,
			})
		}

		const current = repository.trackedBranch ?? repository.defaultBranch
		// No-op when unchanged: don't wipe + resync for a redundant selection.
		if (trackedBranch === current) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"vcs.repository.id": repositoryId,
				"vcs.set_tracked_branch.outcome": "unchanged_noop",
				"vcs.set_tracked_branch.reason": "requested branch equals current tracked branch",
				"vcs.branches.tracked": trackedBranch,
				"vcs.branches.changed": false,
			})
			return { trackedBranch, backfillQueued: false }
		}

		// Change is destructive: point the tracker at the new branch AND wipe the
		// repo's stored (old-branch) commits, then backfill the new branch so the
		// stored set reflects exactly the current tracked branch.
		yield* asPersistence(repo.changeTrackedBranch(orgId, repositoryId, trackedBranch))

		const now = yield* Clock.currentTimeMillis
		const sinceMs = N.subtract(now, BACKFILL_WINDOW_MS)
		yield* asPersistence(
			queue.send({
				kind: "sync-commits",
				provider: GITHUB_PROVIDER,
				externalInstallationId: installation.externalInstallationId,
				externalRepoId: repository.externalRepoId,
				owner: repository.owner,
				name: repository.name,
				branch: trackedBranch,
				sinceMs,
			} satisfies VcsSyncJob),
		)
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.repository.id": repositoryId,
			"vcs.set_tracked_branch.outcome": "changed",
			"vcs.set_tracked_branch.reason": "branch changed; backfill enqueued",
			"vcs.set_tracked_branch.installation_missing": false,
			"vcs.branches.tracked": trackedBranch,
			"vcs.branches.changed": true,
			"vcs.branches.backfill_queued": true,
		})
		return { trackedBranch, backfillQueued: true }
	})

	const setCiTracesEnabled = Effect.fn("GithubConnectService.setCiTracesEnabled")(function* (
		orgId: OrgId,
		enabled: boolean,
	) {
		const installations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
		const active = Option.getOrUndefined(
			Arr.findFirst(installations, (i) => i.provider === GITHUB_PROVIDER && i.status === "active"),
		)
		if (active === undefined) {
			yield* Effect.annotateCurrentSpan({ orgId, "vcs.set_ci_traces.outcome": "not_connected" })
			return yield* new IntegrationsValidationError({ message: "GitHub is not connected." })
		}
		yield* asPersistence(repo.setCiTracesEnabled(orgId, active.id, enabled))
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.set_ci_traces.outcome": "changed",
			"vcs.ci_traces.enabled": enabled,
		})
		return { enabled }
	})

	const setAuditLogEnabled = Effect.fn("GithubConnectService.setAuditLogEnabled")(function* (
		orgId: OrgId,
		enabled: boolean,
	) {
		const installations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
		const active = Option.getOrUndefined(
			Arr.findFirst(installations, (i) => i.provider === GITHUB_PROVIDER && i.status === "active"),
		)
		if (active === undefined) {
			yield* Effect.annotateCurrentSpan({ orgId, "vcs.set_audit_log.outcome": "not_connected" })
			return yield* new IntegrationsValidationError({ message: "GitHub is not connected." })
		}
		const changed = yield* asPersistence(repo.setAuditLogEnabled(orgId, active.id, enabled))
		if (!changed) {
			yield* Effect.annotateCurrentSpan({ orgId, "vcs.set_audit_log.outcome": "not_connected" })
			return yield* new IntegrationsValidationError({ message: "GitHub is not connected." })
		}
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.set_audit_log.outcome": "changed",
			"vcs.audit_log.enabled": enabled,
		})
		return { enabled }
	})

	const setAuditCategories = Effect.fn("GithubConnectService.setAuditCategories")(function* (
		orgId: OrgId,
		changes: GithubAuditCategoryChanges,
	) {
		const notConnected = Effect.annotateCurrentSpan({
			orgId,
			"vcs.set_audit_categories.outcome": "not_connected",
		}).pipe(Effect.andThen(new IntegrationsValidationError({ message: "GitHub is not connected." })))
		const installations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
		const active = Option.getOrUndefined(
			Arr.findFirst(installations, (i) => i.provider === GITHUB_PROVIDER && i.status === "active"),
		)
		if (active === undefined) return yield* notConnected
		// The stored row after the write also holds concurrent saves of other categories.
		const stored = yield* asPersistence(repo.setAuditCategories(orgId, active.id, changes))
		if (Option.isNone(stored)) return yield* notConnected
		const categories = githubAuditCategoryStates(stored.value)
		yield* Effect.annotateCurrentSpan({
			orgId,
			"vcs.set_audit_categories.outcome": "changed",
			"vcs.audit_categories.changed": Arr.join(
				Arr.map(
					Arr.filter(GITHUB_AUDIT_CATEGORIES, (spec) => changes[spec.id] !== undefined),
					(spec) => spec.id,
				),
				",",
			),
		})
		return { categories }
	})

	return {
		getStatus,
		disconnect,
		deleteRepository,
		setTrackedBranch,
		setCiTracesEnabled,
		setAuditLogEnabled,
		setAuditCategories,
	}
}
