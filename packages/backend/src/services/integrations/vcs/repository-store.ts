import { randomUUID } from "node:crypto"
import {
	type OrgId,
	type RepoUpsertInput,
	VcsInstallation,
	VcsInstallationId,
	type VcsProviderId,
	VcsRepo,
	VcsRepositoryId,
	type VcsRepoSyncStatus,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	VcsCommits,
	VcsInstallations,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	VcsRepositories,
	type VcsRepositoryRow,
} from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Option, Schema, String as Str } from "effect"
import { transitionRow } from "@maple/backend/platform/transition-row"
import {
	INSERT_CHUNK_SIZE,
	decodeInstallation,
	decodeAll,
	decodeOne,
	type VcsPersistence,
} from "./vcs-persistence"
import { type SyncHealth } from "./sync-health"

const decodeRepo = Schema.decodeUnknownSync(VcsRepo)
const newRepositoryId = () => Schema.decodeSync(VcsRepositoryId)(randomUUID())

// Every repository column, `prReviewConfig` as stored: it is decoded leniently on its own,
// so a stale stored config never fails a repository read.
const repoColumns = ($: PG.ColumnAccessor<typeof VcsRepositories.columns>) => ({
	...$,
	prReviewConfig: PG.undecoded($.prReviewConfig),
})

const rowToRepo = (row: Omit<VcsRepositoryRow, "prReviewConfig">): VcsRepo =>
	decodeRepo({
		id: row.id,
		orgId: row.orgId,
		provider: row.provider,
		installationId: row.installationId,
		externalRepoId: row.externalRepoId,
		owner: row.owner,
		name: row.name,
		fullName: row.fullName,
		defaultBranch: row.defaultBranch,
		trackedBranch: row.trackedBranch ?? null,
		htmlUrl: row.htmlUrl,
		isPrivate: row.isPrivate,
		isArchived: row.isArchived,
		status: row.status,
		syncStatus: row.syncStatus,
		lastSyncedAt: row.lastSyncedAt,
		lastSyncError: row.lastSyncError ?? null,
		prReviewEnabled: row.prReviewEnabled,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	})

interface RepoSyncStatusUpdate {
	readonly status: VcsRepoSyncStatus
	/** The states this writer expects; a repo another sync moved since is left alone. */
	readonly from: Arr.NonEmptyReadonlyArray<VcsRepoSyncStatus>
	readonly error?: string | null
	readonly syncedAt?: number | null
}

/**
 * Read scope for repository queries — a required argument so every caller must
 * consciously decide whether provider-removed repos are in scope. `"active"`
 * returns only repos still visible to the installation; `"all"` includes those
 * whose access was removed (`status === "removed"`). Most business logic wants
 * `"active"`; the dashboard status (which surfaces the "re-enable / delete"
 * affordances) wants `"all"`.
 */
type RepoQueryScope = "active" | "all"

export const makeRepositoryStore = (
	{ dbExecute, dbRead }: VcsPersistence,
	{ reportInstallationSync }: Pick<SyncHealth, "reportInstallationSync">,
) => {
	const listRepositoriesByInstallation = Effect.fn("VcsRepository.listRepositoriesByInstallation")(
		function* (installationId: VcsInstallationId, scope: RepoQueryScope) {
			const rows = yield* dbRead("vcs_repositories")((db) =>
				db.run(
					PG.from(VcsRepositories)
						.select(repoColumns)
						.where(($) => [
							$.installationId.eq(installationId),
							// "all" includes provider-removed repos; "active" filters them out.
							scope === "active" ? $.status.eq("active") : undefined,
						]),
				),
			)
			return yield* decodeAll("vcs_repositories", rows, rowToRepo)
		},
	)

	// The repositories a refused-push scan reads next: active and unarchived, in id order after
	// `afterId`, with how far each was read.
	const listRuleSuiteScanTargets = Effect.fn("VcsRepository.listRuleSuiteScanTargets")(function* (
		installationId: VcsInstallationId,
		afterId: VcsRepositoryId | undefined,
		limit: number,
	) {
		return yield* dbRead("vcs_repositories")((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(($) => ({
						id: $.id,
						externalRepoId: $.externalRepoId,
						owner: $.owner,
						name: $.name,
						ruleSuitesReadUntil: $.ruleSuitesReadUntil,
					}))
					.where(($) => [
						$.installationId.eq(installationId),
						$.status.eq("active"),
						$.isArchived.eq(false),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(afterId), (afterId) => $.id.gt(afterId)),
						),
					])
					.orderBy(["id", "asc"])
					.limit(limit),
			),
		)
	})

	// Moves a repository's refused-push cursor forward, never back.
	const advanceRuleSuitesReadUntil = Effect.fn("VcsRepository.advanceRuleSuitesReadUntil")(function* (
		repositoryId: VcsRepositoryId,
		readUntilMs: number,
	) {
		yield* dbExecute((db) =>
			db.run(
				PG.update(VcsRepositories)
					.set({ ruleSuitesReadUntil: readUntilMs })
					.where(($) => [
						$.id.eq(repositoryId),
						$.ruleSuitesReadUntil.isNull().or($.ruleSuitesReadUntil.lt(readUntilMs)),
					]),
			),
		)
	})

	// The org's active repositories in one read, whatever installation owns them.
	const listActiveRepositoriesByOrg = Effect.fn("VcsRepository.listActiveRepositoriesByOrg")(function* (
		orgId: OrgId,
	) {
		const rows = yield* dbRead("vcs_repositories")((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(repoColumns)
					.where(($) => [$.orgId.eq(orgId), $.status.eq("active")]),
			),
		)
		return yield* decodeAll("vcs_repositories", rows, rowToRepo)
	})

	// One active repository by case-insensitive full name, with its installation, read live
	// on every call: source access is authorized from this row, never from a snapshot.
	const findActiveRepositoryByFullName = Effect.fn("VcsRepository.findActiveRepositoryByFullName")(
		function* (orgId: OrgId, fullName: string) {
			const rows = yield* dbRead("vcs_repositories")((db) =>
				db.run(
					PG.from(VcsRepositories, "r")
						.innerJoin(VcsInstallations, "i", (repository, installation) =>
							installation.id
								.eq(repository.installationId)
								.and(installation.orgId.eq(repository.orgId)),
						)
						.where(($) => [
							$.orgId.eq(orgId),
							PG.lower($.fullName).eq(Str.toLowerCase(fullName)),
							$.status.eq("active"),
							$.i.orgId.eq(orgId),
							// Mirrors `isInstallationProcessable`: only an active installation grants access.
							$.i.status.eq("active"),
						])
						.select(({ i, ...repository }) => ({
							...repoColumns(repository),
							installation_id: i.id,
							installation_orgId: i.orgId,
							installation_provider: i.provider,
							installation_externalInstallationId: i.externalInstallationId,
							installation_accountLogin: i.accountLogin,
							installation_accountType: i.accountType,
							installation_externalAccountId: i.externalAccountId,
							installation_accountAvatarUrl: i.accountAvatarUrl,
							installation_repositorySelection: i.repositorySelection,
							installation_status: i.status,
							installation_suspendedAt: i.suspendedAt,
							installation_ciTracesEnabled: i.ciTracesEnabled,
							installation_auditLogEnabled: i.auditLogEnabled,
							installation_auditCategories: i.auditCategories,
							installation_repositoryDiscovery: i.repositoryDiscovery,
							installation_installedByUserId: i.installedByUserId,
							installation_createdAt: i.createdAt,
							installation_updatedAt: i.updatedAt,
						}))
						.orderBy(["id", "asc"])
						.limit(1),
				),
			)
			const row = Option.fromNullishOr(rows[0])
			if (Option.isNone(row)) {
				return Option.none<{
					readonly installation: VcsInstallation
					readonly repository: VcsRepo
				}>()
			}
			const repository = yield* decodeOne("vcs_repositories", row.value, rowToRepo)
			const installation = yield* decodeOne("vcs_installations", row.value, (r) =>
				decodeInstallation({
					id: r.installation_id,
					orgId: r.installation_orgId,
					provider: r.installation_provider,
					externalInstallationId: r.installation_externalInstallationId,
					accountLogin: r.installation_accountLogin,
					accountType: r.installation_accountType,
					externalAccountId: r.installation_externalAccountId,
					accountAvatarUrl: r.installation_accountAvatarUrl ?? null,
					repositorySelection: r.installation_repositorySelection,
					status: r.installation_status,
					suspendedAt: r.installation_suspendedAt,
					ciTracesEnabled: r.installation_ciTracesEnabled,
					auditLogEnabled: r.installation_auditLogEnabled,
					auditCategories: r.installation_auditCategories,
					repositoryDiscovery: r.installation_repositoryDiscovery,
					installedByUserId: r.installation_installedByUserId,
					createdAt: r.installation_createdAt,
					updatedAt: r.installation_updatedAt,
				}),
			)
			return Option.some({ installation, repository })
		},
	)

	// THE external → internal resolver for repositories. Returns the whole row
	// (including internal `id` and `installationId`) so the sync path never needs
	// a separate refetch. Org-scoped so a tenant can't read another's repo.
	const resolveRepository = Effect.fn("VcsRepository.resolveRepository")(function* (
		orgId: OrgId,
		provider: VcsProviderId,
		externalRepoId: string,
	) {
		const rows = yield* dbRead("vcs_repositories")((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(repoColumns)
					.where(($) => [
						$.orgId.eq(orgId),
						$.provider.eq(provider),
						$.externalRepoId.eq(externalRepoId),
					])
					.limit(1),
			),
		)
		const row = Option.fromNullishOr(rows[0])
		if (Option.isNone(row)) return Option.none<VcsRepo>()
		const decoded = yield* decodeOne("vcs_repositories", row.value, rowToRepo)
		return Option.some(decoded)
	})

	// Look up a repo by Maple's own id — org-scoped as a safety bound
	// (UUIDs are globally unique, but the org filter prevents cross-tenant reads).
	const getRepositoryById = Effect.fn("VcsRepository.getRepositoryById")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		const rows = yield* dbRead("vcs_repositories")((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(repoColumns)
					.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
					.limit(1),
			),
		)
		const row = Option.fromNullishOr(rows[0])
		if (Option.isNone(row)) return Option.none<VcsRepo>()
		const decoded = yield* decodeOne("vcs_repositories", row.value, rowToRepo)
		return Option.some(decoded)
	})

	// Bulk sibling of getRepositoryById. The services table resolves a whole
	// page of deploy rows at once; issuing one read per repository would turn
	// a single request into N outbound calls, which is the dominant driver of
	// Postgres latency on this worker.
	const getRepositoriesByIds = Effect.fn("VcsRepository.getRepositoriesByIds")(function* (
		orgId: OrgId,
		repositoryIds: ReadonlyArray<VcsRepositoryId>,
	) {
		if (repositoryIds.length === 0) return Arr.empty<VcsRepo>()
		const rows = yield* dbRead("vcs_repositories")((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select(repoColumns)
					.where(($) => [$.orgId.eq(orgId), $.id.in_(...new Set(repositoryIds))]),
			),
		)
		return yield* Effect.forEach(rows, (row) => decodeOne("vcs_repositories", row, rowToRepo))
	})

	// Persist the installation's repositories. Takes the resolved installation
	// (not raw ids) so org/provider/internal-installation-id all come from one
	// entity — the rows link to it by our internal `installationId`.
	const upsertRepositories = Effect.fn("VcsRepository.upsertRepositories")(function* (
		installation: VcsInstallation,
		repos: ReadonlyArray<RepoUpsertInput>,
	) {
		if (repos.length === 0) return
		const now = yield* Clock.currentTimeMillis
		const values = Arr.map(repos, (r) => ({
			id: newRepositoryId(),
			orgId: installation.orgId,
			provider: installation.provider,
			installationId: installation.id,
			externalRepoId: r.externalRepoId,
			owner: r.owner,
			name: r.name,
			fullName: r.fullName,
			defaultBranch: r.defaultBranch,
			// Seed the tracked branch to the default on first discovery. Left
			// untouched on conflict below (the user owns it thereafter).
			trackedBranch: r.defaultBranch,
			htmlUrl: r.htmlUrl,
			isPrivate: r.isPrivate,
			isArchived: r.isArchived,
			// Every repo handed to upsert is one the installation can currently
			// see, so it is active. Set explicitly (not via column default) so the
			// conflict clause below can reactivate a previously-removed repo.
			status: "active" as const,
			createdAt: now,
			updatedAt: now,
		}))
		// Share-lock the owning installation for the duration of the write. A purge
		// deletes the installation row FIRST, so it either waits for this lock and
		// then sweeps these rows, or has already won — and a worker holding a stale
		// snapshot writes nothing instead of resurrecting purged data.
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const parent = yield* db.run(
						PG.from(VcsInstallations)
							.select("id")
							.where(($) => [$.orgId.eq(installation.orgId), $.id.eq(installation.id)])
							.forShare(),
					)
					if (parent.length === 0) return
					yield* Effect.forEach(
						Arr.chunksOf(values, INSERT_CHUNK_SIZE),
						(chunk) =>
							db.run(
								PG.insertInto(VcsRepositories)
									.values(chunk)
									.onConflictDoUpdate({
										target: ["orgId", "provider", "externalRepoId"],
										set: (_, excluded) => ({
											// A repo can be reassigned to a different installation; refresh the link.
											installationId: excluded.installationId,
											owner: excluded.owner,
											name: excluded.name,
											fullName: excluded.fullName,
											defaultBranch: excluded.defaultBranch,
											htmlUrl: excluded.htmlUrl,
											isPrivate: excluded.isPrivate,
											isArchived: excluded.isArchived,
											// Reactivate on re-add: a repo present in this upsert is visible
											// again, so a prior "removed" soft-delete is cleared. (sync_status
											// is deliberately left untouched; its backfill state still holds.)
											status: excluded.status,
											updatedAt: excluded.updatedAt,
										}),
									}),
							),
						{ discard: true },
					)
				}),
			),
		)
	})

	// Soft-delete: the provider revoked access to this repo. The row and its
	// synced commits are kept (so history survives and a re-grant reactivates
	// cleanly via upsertRepositories); `status` gates further event processing.
	const markRepositoryRemoved = Effect.fn("VcsRepository.markRepositoryRemoved")(function* (
		repositoryId: VcsRepositoryId,
	) {
		const now = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.update(VcsRepositories)
					.set({ status: "removed", updatedAt: now })
					.where(($) => [$.id.eq(repositoryId)]),
			),
		)
	})

	// Hard-delete a single repo and its commits by Maple's own repository id.
	// User-initiated only: the dashboard "delete from Maple" action. Confirm the
	// row exists for this org first (so a foreign/absent id is a no-op, not a
	// blind delete). Idempotent.
	const purgeRepository = Effect.fn("VcsRepository.purgeRepository")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) {
		const repoRows = yield* dbExecute((db) =>
			db.run(
				PG.from(VcsRepositories)
					.select("id")
					.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
					.limit(1),
			),
		)
		if (repoRows[0]?.id === undefined) return false
		// One atomic transaction, PARENT FIRST: deleting the repo row before its
		// children pairs with the share-lock gates in the child upserts — an
		// in-flight sync either commits before this delete acquires the row lock
		// (its rows are swept below) or sees the row gone and writes nothing.
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* db.run(
						PG.deleteFrom(VcsRepositories).where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(repositoryId),
						]),
					)
					yield* db.run(
						PG.deleteFrom(VcsRepositoryBranches).where(($) => [$.repositoryId.eq(repositoryId)]),
					)
					yield* db.run(PG.deleteFrom(VcsCommits).where(($) => [$.repositoryId.eq(repositoryId)]))
					yield* db.run(
						PG.deleteFrom(VcsRepositoryPrActivity).where(($) => [
							$.repositoryId.eq(repositoryId),
						]),
					)
				}),
			),
		)
		return true
	})

	// Write a sync-status transition, guarded on the states the caller expects and on the
	// repo still being active. `last_synced_at` is touched ONLY when the caller passes
	// `syncedAt` (a sync actually completed). Reports whether the write applied.
	const updateRepoSyncStatus = Effect.fn("VcsRepository.updateRepoSyncStatus")(function* (
		repositoryId: VcsRepositoryId,
		update: RepoSyncStatusUpdate,
	) {
		const now = yield* Clock.currentTimeMillis
		const applied = yield* transitionRow(
			{ table: "vcs_repositories", id: repositoryId, from: update.from, to: update.status },
			(from) =>
				dbExecute((db) =>
					db.run(
						PG.update(VcsRepositories)
							.set({
								syncStatus: update.status,
								lastSyncError: update.error ?? null,
								...("syncedAt" in update
									? { lastSyncedAt: update.syncedAt ?? null }
									: undefined),
								updatedAt: now,
							})
							.where(($) => [
								$.id.eq(repositoryId),
								$.status.eq("active"),
								$.syncStatus.in_(...from),
							])
							.returning("id"),
					),
				),
		).pipe(
			Effect.as(true),
			Effect.catchTag("@maple/backend/TransitionConflictError", () => Effect.succeed(false)),
		)
		// Only a settled sync speaks for the installation; a start or a backfill step does not.
		if (applied && (update.status === "ready" || update.status === "error")) {
			yield* reportInstallationSync(repositoryId, now)
		}
		return applied
	})

	// Flag a single repo's sync as errored without touching its cursor /
	// last-synced time (a failed fetch must not wipe prior progress).
	const markRepoSyncError = (
		repositoryId: VcsRepositoryId,
		message: string,
		from: Arr.NonEmptyReadonlyArray<VcsRepoSyncStatus>,
	) => updateRepoSyncStatus(repositoryId, { status: "error", from, error: message })

	return {
		listRepositoriesByInstallation,
		listRuleSuiteScanTargets,
		advanceRuleSuitesReadUntil,
		listActiveRepositoriesByOrg,
		findActiveRepositoryByFullName,
		resolveRepository,
		getRepositoryById,
		getRepositoriesByIds,
		upsertRepositories,
		markRepositoryRemoved,
		purgeRepository,
		updateRepoSyncStatus,
		markRepoSyncError,
	}
}
