import { randomUUID } from "node:crypto"
import {
	type BranchUpsertInput,
	type CommitUpsertInput,
	GitCommitSha,
	mergePrReviewConfig,
	type OrgId,
	PrReviewModel,
	PrReviewOrgSettings,
	PrReviewRepositoryConfig,
	type RepoUpsertInput,
	type UserId,
	VcsBranch,
	VcsBranchId,
	VcsCommit,
	VcsCommitRowId,
	VcsInstallation,
	VcsInstallationId,
	type VcsInstallStatus,
	type VcsProviderId,
	VcsRepo,
	type VcsRepoSelection,
	VcsRepoDecodeError,
	VcsRepoPersistenceError,
	type VcsAccountType,
	VcsRepositoryId,
	type VcsRepoSyncStatus,
	type VcsRepositoryDiscovery,
} from "@maple/domain/http"
import type { MapleDb } from "@maple/db/client"
import { GITHUB_AUDIT_CATEGORIES, type GithubAuditCategoryChanges } from "@maple/domain/github-audit"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	PrReviewSettings,
	VcsCommits,
	VcsInstallations,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	type VcsCommitRow,
	type VcsInstallationRow,
	type VcsRepositoryBranchRow,
	VcsRepositories,
	type VcsRepositoryRow,
	Sources,
} from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Number as N,
	Option,
	Schema,
	String as Str,
} from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { transitionRow } from "@maple/backend/platform/transition-row"
import {
	deleteSourcesOf,
	upsertWithSource,
	integrationSourceName,
	type PollOutcome,
	reportPoll,
} from "@maple/backend/services/integrations/integration-sources"
import {
	decideInstallationStatus,
	type InstallationStatusEvent,
	type InstallationStatusTransition,
} from "./installation-status"

// Postgres caps bind parameters at 65535. Chunk unbounded `in_(...)` filters
// and bulk inserts so a large installation (every repo/commit at once) stays well
// under the limit; the row chunk leaves ample headroom for the widest table.
const INARRAY_CHUNK_SIZE = 1000
const DAY_MS = 86_400_000

/** The start of the UTC day holding `ms`, for a non-negative epoch time. */
const startOfUtcDay = (ms: number): number => N.subtract(ms, N.remainder(ms, DAY_MS))
const INSERT_CHUNK_SIZE = 1000

const decodeInstallation = Schema.decodeUnknownSync(VcsInstallation)
const decodeRepo = Schema.decodeUnknownSync(VcsRepo)
const decodeCommit = Schema.decodeUnknownSync(VcsCommit)
const decodePrReviewConfig = Schema.decodeUnknownOption(PrReviewRepositoryConfig)
const decodePrReviewModel = Schema.decodeUnknownOption(PrReviewModel)
const decodeBranch = Schema.decodeUnknownSync(VcsBranch)
// Validate the SHA shape via the branded type (the regex lives only there);
// a malformed SHA throws and is caught into a VcsRepoDecodeError on write.
const decodeGitSha = Schema.decodeUnknownSync(GitCommitSha)
const newInstallationId = () => Schema.decodeSync(VcsInstallationId)(randomUUID())
const newRepositoryId = () => Schema.decodeSync(VcsRepositoryId)(randomUUID())
const newCommitRowId = () => Schema.decodeSync(VcsCommitRowId)(randomUUID())
const newBranchId = () => Schema.decodeSync(VcsBranchId)(randomUUID())

// Share-lock a repository row for the child upserts' purge gate (see upsertRepositories).
const lockRepositoryRow = (orgId: OrgId, repositoryId: VcsRepositoryId) =>
	PG.from(VcsRepositories)
		.select("id")
		.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
		.forShare()

// Every commit column, joined to its owning repo (existence only) so a commit
// orphaned by a purge racing a stale write is unreadable.
const commitsWithLiveRepo = () =>
	PG.from(VcsCommits)
		.innerJoin(VcsRepositories, "r", (commit, repo) => commit.repositoryId.eq(repo.id))
		.select()

const toPersistenceError = (error: DatabaseError) => new VcsRepoPersistenceError({ message: error.message })

// A stored row the table codecs reject is a decode failure of that table, not a persistence one.
const toReadError = (table: string) => (error: DatabaseError) =>
	Schema.is(PG.CompiledQueryDecodeError)(error.cause)
		? new VcsRepoDecodeError({ message: error.message, table })
		: toPersistenceError(error)

const decodeAll = <Row, A>(table: string, rows: ReadonlyArray<Row>, f: (row: Row) => A) =>
	Effect.try({
		try: () => Arr.map(rows, f),
		catch: (err) =>
			new VcsRepoDecodeError({
				message: err instanceof Error ? err.message : "row decode failed",
				table,
			}),
	})

const decodeOne = <Row, A>(table: string, row: Row, f: (row: Row) => A) =>
	Effect.try({
		try: () => f(row),
		catch: (err) =>
			new VcsRepoDecodeError({
				message: err instanceof Error ? err.message : "row decode failed",
				table,
			}),
	})

const rowToInstallation = (row: VcsInstallationRow): VcsInstallation =>
	decodeInstallation({
		id: row.id,
		orgId: row.orgId,
		provider: row.provider,
		externalInstallationId: row.externalInstallationId,
		accountLogin: row.accountLogin,
		accountType: row.accountType,
		externalAccountId: row.externalAccountId,
		accountAvatarUrl: row.accountAvatarUrl ?? null,
		repositorySelection: row.repositorySelection,
		status: row.status,
		suspendedAt: row.suspendedAt,
		ciTracesEnabled: row.ciTracesEnabled,
		auditLogEnabled: row.auditLogEnabled,
		auditCategories: row.auditCategories,
		repositoryDiscovery: row.repositoryDiscovery,
		installedByUserId: row.installedByUserId,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	})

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

const rowToCommit = (row: VcsCommitRow): VcsCommit =>
	decodeCommit({
		id: row.id,
		orgId: row.orgId,
		provider: row.provider,
		repositoryId: row.repositoryId,
		sha: row.sha,
		message: row.message,
		authorName: row.authorName ?? null,
		authorEmail: row.authorEmail ?? null,
		authorLogin: row.authorLogin ?? null,
		authorAvatarUrl: row.authorAvatarUrl ?? null,
		authoredAt: row.authoredAt,
		committedAt: row.committedAt,
		htmlUrl: row.htmlUrl,
		createdAt: row.createdAt,
	})

const rowToBranch = (row: VcsRepositoryBranchRow): VcsBranch =>
	decodeBranch({
		id: row.id,
		orgId: row.orgId,
		provider: row.provider,
		repositoryId: row.repositoryId,
		name: row.name,
		isDefault: row.isDefault,
		headSha: row.headSha ?? null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	})

// Note: `status` is intentionally not part of the upsert input. A new row gets
// the schema column default ("active"); all status transitions (suspend /
// disconnect / unsuspend) go through `transitionInstallationStatus`, so a reconciling
// upsert never touches an existing installation's status.
interface UpsertInstallationInput {
	readonly orgId: OrgId
	readonly provider: VcsProviderId
	readonly externalInstallationId: string
	readonly accountLogin: string
	readonly accountType: VcsAccountType
	readonly externalAccountId: string
	readonly accountAvatarUrl: string | null
	readonly repositorySelection: VcsRepoSelection
	readonly installedByUserId: UserId
	readonly repositoryDiscovery?: VcsRepositoryDiscovery
}

interface RepoSyncStatusUpdate {
	readonly status: VcsRepoSyncStatus
	/** The states this writer expects; a repo another sync moved since is left alone. */
	readonly from: Arr.NonEmptyReadonlyArray<VcsRepoSyncStatus>
	readonly error?: string | null
	readonly syncedAt?: number | null
}

/** Every sync status: a fresh sync start, or a provider verdict that holds whatever the walk state. */
export const ANY_REPO_SYNC_STATUS: Arr.NonEmptyReadonlyArray<VcsRepoSyncStatus> = [
	"pending",
	"backfilling",
	"ready",
	"error",
]

/**
 * Read scope for repository queries — a required argument so every caller must
 * consciously decide whether provider-removed repos are in scope. `"active"`
 * returns only repos still visible to the installation; `"all"` includes those
 * whose access was removed (`status === "removed"`). Most business logic wants
 * `"active"`; the dashboard status (which surfaces the "re-enable / delete"
 * affordances) wants `"all"`.
 */
type RepoQueryScope = "active" | "all"

/** A repository whose last sync failed, with or without a recorded reason. */
const repoFailing = (repo: { readonly syncStatus: string; readonly lastSyncError: string | null }) =>
	repo.syncStatus === "error" || repo.lastSyncError !== null

export class VcsRepository extends Context.Service<VcsRepository>()(
	"@maple/backend/services/vcs/VcsRepository",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "VcsRepository", toPersistenceError)
			const dbRead = (table: string) => makeDbExecute(database, "VcsRepository", toReadError(table))

			const selectInstallationRow = (provider: VcsProviderId, externalInstallationId: string) =>
				dbRead("vcs_installations")((db) =>
					db.run(
						PG.from(VcsInstallations)
							.select()
							.where(($) => [
								$.provider.eq(provider),
								$.externalInstallationId.eq(externalInstallationId),
							])
							.limit(1),
					),
				)

			// THE external → internal resolver for installations. Returns the whole row
			// (including our internal `id`) so callers never need a resolve-then-refetch.
			const resolveInstallation = Effect.fn("VcsRepository.resolveInstallation")(function* (
				provider: VcsProviderId,
				externalInstallationId: string,
			) {
				const rows = yield* selectInstallationRow(provider, externalInstallationId)
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) return Option.none<VcsInstallation>()
				const decoded = yield* decodeOne("vcs_installations", row.value, rowToInstallation)
				return Option.some(decoded)
			})

			const listInstallationsByOrg = Effect.fn("VcsRepository.listInstallationsByOrg")(function* (
				orgId: OrgId,
			) {
				const rows = yield* dbRead("vcs_installations")((db) =>
					db.run(
						PG.from(VcsInstallations)
							.select()
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				return yield* decodeAll("vcs_installations", rows, rowToInstallation)
			})

			// Every installation across every org — the cross-org listing the sync
			// scheduler walks. Status is not filtered here; the caller applies
			// `isInstallationProcessable` (the single place that rule lives).
			const listAllInstallations = Effect.fn("VcsRepository.listAllInstallations")(function* () {
				const rows = yield* dbRead("vcs_installations")((db) =>
					db.run(PG.from(VcsInstallations).select()),
				)
				return yield* decodeAll("vcs_installations", rows, rowToInstallation)
			})

			// Look up an installation by Maple's own id — org-scoped as a safety bound
			// (UUIDs are globally unique, but the org filter prevents cross-tenant reads).
			const getInstallationById = Effect.fn("VcsRepository.getInstallationById")(function* (
				orgId: OrgId,
				installationId: VcsInstallationId,
			) {
				const rows = yield* dbRead("vcs_installations")((db) =>
					db.run(
						PG.from(VcsInstallations)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(installationId)])
							.limit(1),
					),
				)
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) return Option.none<VcsInstallation>()
				const decoded = yield* decodeOne("vcs_installations", row.value, rowToInstallation)
				return Option.some(decoded)
			})

			const upsertInstallation = Effect.fn("VcsRepository.upsertInstallation")(function* (
				input: UpsertInstallationInput,
			) {
				const now = yield* Clock.currentTimeMillis
				const id = newInstallationId()
				// An installation sends CI traces as its own source, created with the row. A reinstall keeps
				// the row and so its source.
				const rows = yield* dbRead("vcs_installations")((db) =>
					db.transaction(
						upsertWithSource(
							db,
							input.orgId,
							{ platform: "github", name: integrationSourceName.github(input) },
							now,
							db
								.run(
									PG.from(VcsInstallations)
										.select("sourceId")
										.where(($) => [
											$.provider.eq(input.provider),
											$.externalInstallationId.eq(input.externalInstallationId),
										])
										.limit(1)
										// Held until the upsert, so a concurrent purge cannot delete the reused source.
										.forUpdate(),
								)
								.pipe(Effect.map(([row]) => row?.sourceId ?? null)),
							(sourceId) =>
								db
									.run(
										PG.insertInto(VcsInstallations)
											// `status`/`suspended_at` are omitted: a new row takes the schema
											// default ("active"), and on conflict they are left untouched so a
											// reconcile can't un-suspend. Status is owned by markInstallationStatus.
											.values({
												id,
												orgId: input.orgId,
												sourceId,
												provider: input.provider,
												externalInstallationId: input.externalInstallationId,
												accountLogin: input.accountLogin,
												accountType: input.accountType,
												externalAccountId: input.externalAccountId,
												accountAvatarUrl: input.accountAvatarUrl,
												repositorySelection: input.repositorySelection,
												installedByUserId: input.installedByUserId,
												repositoryDiscovery: input.repositoryDiscovery ?? null,
												createdAt: now,
												updatedAt: now,
											})
											.onConflictDoUpdate({
												target: ["provider", "externalInstallationId"],
												where: ($) => $.orgId.eq(input.orgId),
												// Ownership columns (org_id, installed_by_user_id, created_at) and
												// status/suspended_at are immutable on conflict; only mutable
												// provider metadata is refreshed.
												set: (_, excluded) => ({
													accountLogin: excluded.accountLogin,
													accountType: excluded.accountType,
													externalAccountId: excluded.externalAccountId,
													accountAvatarUrl: excluded.accountAvatarUrl,
													repositorySelection: excluded.repositorySelection,
													updatedAt: excluded.updatedAt,
													repositoryDiscovery:
														input.repositoryDiscovery === undefined
															? undefined
															: excluded.repositoryDiscovery,
												}),
											})
											.returning(),
									)
									.pipe(Effect.map(([row]) => row)),
						).pipe(Effect.map((row) => [row])),
					),
				)

				// `.returning()` gives back the upserted row in the same round-trip, avoiding
				// a read-after-write race with a concurrent status change.
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) {
					return yield* new VcsRepoPersistenceError({
						message: "Installation upsert returned no row",
					})
				}
				return yield* decodeOne("vcs_installations", row.value, rowToInstallation)
			})

			// The row lock serializes acknowledgements with reconnect's upsert. A prior job,
			// duplicate delivery, or scheduled sync cannot settle a newer connect request.
			const finishRepositoryDiscovery = Effect.fn("VcsRepository.finishRepositoryDiscovery")(function* (
				installationId: VcsInstallationId,
				discovery: Exclude<VcsRepositoryDiscovery, { readonly _tag: "Pending" }>,
			) {
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [row] = yield* db.run(
								PG.from(VcsInstallations)
									.select("repositoryDiscovery")
									.where(($) => [$.id.eq(installationId)])
									.forUpdate(),
							)
							if (
								row?.repositoryDiscovery?._tag !== "Pending" ||
								row.repositoryDiscovery.requestId !== discovery.requestId
							)
								return
							yield* db.run(
								PG.update(VcsInstallations)
									.set({ repositoryDiscovery: discovery })
									.where(($) => [$.id.eq(installationId)]),
							)
						}),
					),
				)
			})

			/** Health reporting is best effort: a failed report never fails the write it follows. */
			const reportBestEffort = (report: Effect.Effect<void, VcsRepoPersistenceError>) =>
				report.pipe(
					Effect.catchTag("@maple/http/errors/VcsRepoPersistenceError", (error) =>
						Effect.logWarning("[VCS] GitHub source poll report failed").pipe(
							Effect.annotateLogs({ error: error.message }),
						),
					),
				)

			// A reactivation reconnects the source at once with its repositories' health: an
			// installation without repositories never settles a sync that would.
			const reportInstallationStatus = (
				installationId: VcsInstallationId,
				status: VcsInstallStatus,
				rows: ReadonlyArray<{ readonly sourceId: VcsInstallationRow["sourceId"] }>,
				now: number,
			) =>
				Effect.forEach(
					rows,
					(row) =>
						reportBestEffort(
							dbExecute((db) =>
								Effect.gen(function* () {
									const outcome: PollOutcome =
										status === "active"
											? yield* installationOutcome(db, installationId)
											: {
													_tag: "Disconnected",
													reason: `The GitHub installation is ${status}`,
												}
									yield* reportPoll(db, row.sourceId, outcome, now)
								}),
							),
						),
					{ discard: true },
				)

			/** Sets a status unconditionally. Queue events go through `transitionInstallationStatus`. */
			const markInstallationStatus = Effect.fn("VcsRepository.markInstallationStatus")(function* (
				installationId: VcsInstallationId,
				status: VcsInstallStatus,
			) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(VcsInstallations)
							.set({
								status,
								suspendedAt: status === "suspended" ? now : null,
								statusChangedAt: now,
								updatedAt: now,
							})
							.where(($) => [$.id.eq(installationId)])
							.returning("sourceId"),
					),
				)
				yield* reportInstallationStatus(installationId, status, rows, now)
			})

			// Compare-and-set on the status and ordering mark that were read: a concurrent writer
			// makes the update miss, and the event is decided again against the new row.
			const attemptStatusTransition = (
				installationId: VcsInstallationId,
				event: InstallationStatusEvent,
				eventAt: number,
				attemptsLeft: number,
			): Effect.Effect<Option.Option<InstallationStatusTransition>, VcsRepoPersistenceError> =>
				Effect.gen(function* () {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(VcsInstallations)
								.select("status", "suspendedAt", "statusChangedAt")
								.where(($) => [$.id.eq(installationId)])
								.limit(1),
						),
					)
					const current = rows[0]
					if (current === undefined) return Option.none<InstallationStatusTransition>()
					const decision = decideInstallationStatus({
						event,
						eventAt,
						statusChangedAt: current.statusChangedAt,
					})
					if (decision._tag === "Ignore") {
						return Option.some({
							applied: false,
							status: current.status,
							suspendedAt: current.suspendedAt,
						})
					}
					const now = yield* Clock.currentTimeMillis
					const changes = decision.status !== current.status
					const suspendedAt = changes
						? decision.status === "suspended"
							? now
							: null
						: current.suspendedAt
					const updated = yield* dbExecute((db) =>
						db.run(
							PG.update(VcsInstallations)
								.set({
									status: decision.status,
									suspendedAt,
									statusChangedAt: eventAt,
									updatedAt: now,
								})
								.where(($) => [
									$.id.eq(installationId),
									$.status.eq(current.status),
									current.statusChangedAt === null
										? $.statusChangedAt.isNull()
										: $.statusChangedAt.eq(current.statusChangedAt),
								])
								.returning("sourceId"),
						),
					)
					if (updated.length === 0) {
						if (attemptsLeft > 1) {
							return yield* attemptStatusTransition(
								installationId,
								event,
								eventAt,
								N.decrement(attemptsLeft),
							)
						}
						return yield* new VcsRepoPersistenceError({
							message: "Installation status changed concurrently; the job will be retried",
						})
					}
					if (changes)
						yield* reportInstallationStatus(installationId, decision.status, updated, now)
					return Option.some({ applied: true, status: decision.status, suspendedAt })
				})

			/** Applies a status event in event order, so a retried or reordered job can't undo a newer one. */
			const transitionInstallationStatus = Effect.fn("VcsRepository.transitionInstallationStatus")(
				function* (
					installationId: VcsInstallationId,
					event: InstallationStatusEvent,
					eventAt: number,
				) {
					return yield* attemptStatusTransition(installationId, event, eventAt, 3)
				},
			)

			/** An installation's repositories as one poll outcome: Ok, or the first failing one's error. */
			const installationOutcome = Effect.fnUntraced(function* (
				db: MapleDb,
				installationId: VcsInstallationId,
			) {
				const repos = yield* db.run(
					PG.from(VcsRepositories)
						.select("fullName", "syncStatus", "lastSyncError")
						.where(($) => [$.installationId.eq(installationId), $.status.eq("active")])
						.orderBy(($) => [[$.fullName, "asc"]]),
				)
				const failing = Arr.filter(repos, repoFailing)
				const resources =
					repos.length >= 2 ? { resources: { total: repos.length, unhealthy: failing.length } } : {}
				const first = failing[0]
				const outcome: PollOutcome =
					first === undefined
						? { _tag: "Ok", ...resources }
						: {
								_tag: "Failed",
								error: `${first.fullName}: ${first.lastSyncError ?? "the last sync failed"}`,
								...resources,
							}
				return outcome
			})

			/**
			 * After a repository's sync settles, reports its installation's repositories on the
			 * installation's source: Ok, or the first failing repository's error.
			 */
			const reportInstallationSync = (repositoryId: VcsRepositoryId, now: number) =>
				reportBestEffort(
					dbExecute((db) =>
						Effect.gen(function* () {
							const [target] = yield* db.run(
								PG.from(VcsRepositories)
									.select("installationId", "syncStatus", "lastSyncError")
									.where(($) => [$.id.eq(repositoryId)])
									.limit(1),
							)
							if (target === undefined) return
							const [installation] = yield* db.run(
								PG.from(VcsInstallations)
									.select("sourceId", "status")
									.where(($) => [$.id.eq(target.installationId)])
									.limit(1),
							)
							// A suspended or removed installation keeps its disconnect until it is reactivated.
							if (installation === undefined || installation.status !== "active") return
							const sourceId = installation.sourceId
							if (sourceId === null) return
							// A healthy installation reported in the last minute: another healthy repo changes nothing,
							// and an installation sync settles every repo in a burst.
							const [source] = yield* db.run(
								PG.from(Sources)
									.select("lastPollAt", "lastPollError")
									.where(($) => [$.id.eq(sourceId)])
									.limit(1),
							)
							if (
								!repoFailing(target) &&
								source !== undefined &&
								source.lastPollError === null &&
								source.lastPollAt !== null &&
								N.subtract(now, source.lastPollAt) < 60_000
							) {
								return
							}
							const outcome = yield* installationOutcome(db, target.installationId)
							yield* reportPoll(db, sourceId, outcome, now)
						}),
					),
				)

			// Org-scoped, so an installation id from another tenant no-ops.
			const setCiTracesEnabled = Effect.fn("VcsRepository.setCiTracesEnabled")(function* (
				orgId: OrgId,
				installationId: VcsInstallationId,
				enabled: boolean,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(VcsInstallations)
							.set({ ciTracesEnabled: enabled, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.id.eq(installationId)]),
					),
				)
			})

			// Org-scoped and active-only: false when the installation was removed, suspended or
			// belongs to another tenant since it was read.
			// Refused pushes are read from each repository's cursor. Turning their collection off
			// clears the cursors, and turning it on starts cleared ones now, so a re-enabled org never
			// backfills refusals from while it was off.
			const restartRuleSuiteCursors = Effect.fn("VcsRepository.restartRuleSuiteCursors")(function* (
				installationId: VcsInstallationId,
				collecting: boolean,
				now: number,
			) {
				yield* dbExecute((db) =>
					db.run(
						PG.update(VcsRepositories)
							.set({ ruleSuitesReadUntil: collecting ? now : null })
							.where(($) => [
								$.installationId.eq(installationId),
								collecting ? $.ruleSuitesReadUntil.isNull() : undefined,
							]),
					),
				)
			})

			const setAuditLogEnabled = Effect.fn("VcsRepository.setAuditLogEnabled")(function* (
				orgId: OrgId,
				installationId: VcsInstallationId,
				enabled: boolean,
			) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(VcsInstallations)
							.set({ auditLogEnabled: enabled, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.id.eq(installationId), $.status.eq("active")])
							.returning("id"),
					),
				)
				if (rows.length > 0) yield* restartRuleSuiteCursors(installationId, enabled, now)
				return rows.length > 0
			})

			// Writes only the categories sent, each its own key, so two people saving different
			// categories at once both keep their change. Same scoping as `setAuditLogEnabled`; none
			// when nothing was written, else the stored choices after the write.
			const setAuditCategories = Effect.fn("VcsRepository.setAuditCategories")(function* (
				orgId: OrgId,
				installationId: VcsInstallationId,
				changes: GithubAuditCategoryChanges,
			) {
				const now = yield* Clock.currentTimeMillis
				const entries = Arr.flatMap(GITHUB_AUDIT_CATEGORIES, (spec) => {
					const enabled = changes[spec.id]
					return enabled === undefined ? [] : [[spec.id, enabled] as const]
				})
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(VcsInstallations)
							.set(($) => ({
								auditCategories: Arr.match(entries, {
									onEmpty: () => $.auditCategories,
									onNonEmpty: ([[firstId, firstEnabled], ...rest]) =>
										Arr.reduce(
											rest,
											PG.jsonSet($.auditCategories, [firstId], firstEnabled),
											(doc, [id, enabled]) => PG.jsonSet(doc, [id], enabled),
										),
								}),
								updatedAt: now,
							}))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(installationId), $.status.eq("active")])
							.returning("auditCategories"),
					),
				)
				const refusedPushes = changes.refusedPushes
				if (rows.length > 0 && refusedPushes !== undefined)
					yield* restartRuleSuiteCursors(installationId, refusedPushes, now)
				return Option.map(Arr.head(rows), (row) => row.auditCategories)
			})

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
								afterId === undefined ? undefined : $.id.gt(afterId),
							])
							.orderBy(["id", "asc"])
							.limit(limit),
					),
				)
			})

			// Moves a repository's refused-push cursor forward, never back.
			const advanceRuleSuitesReadUntil = Effect.fn("VcsRepository.advanceRuleSuitesReadUntil")(
				function* (repositoryId: VcsRepositoryId, readUntilMs: number) {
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
				},
			)

			// The org's active repositories in one read, whatever installation owns them.
			const listActiveRepositoriesByOrg = Effect.fn("VcsRepository.listActiveRepositoriesByOrg")(
				function* (orgId: OrgId) {
					const rows = yield* dbRead("vcs_repositories")((db) =>
						db.run(
							PG.from(VcsRepositories)
								.select(repoColumns)
								.where(($) => [$.orgId.eq(orgId), $.status.eq("active")]),
						),
					)
					return yield* decodeAll("vcs_repositories", rows, rowToRepo)
				},
			)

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
								PG.deleteFrom(VcsRepositoryBranches).where(($) => [
									$.repositoryId.eq(repositoryId),
								]),
							)
							yield* db.run(
								PG.deleteFrom(VcsCommits).where(($) => [$.repositoryId.eq(repositoryId)]),
							)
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

			// Persist commits for an already-resolved repository. Commits belong to the
			// repo only (no commit↔branch link — a repo tracks one branch at a time).
			// Idempotent: upsert on (repository_id, sha). The commit row denormalizes
			// org/provider for the dashboard's (org_id, sha) lookup.
			const upsertCommits = Effect.fn("VcsRepository.upsertCommits")(function* (
				repository: VcsRepo,
				commits: ReadonlyArray<CommitUpsertInput>,
			) {
				if (commits.length === 0) return 0
				const now = yield* Clock.currentTimeMillis
				// Decode every SHA through the branded type before writing — a bad SHA
				// throws here and is mapped to VcsRepoDecodeError below.
				const decoded = yield* Effect.try({
					try: () =>
						Arr.map(commits, (c) => {
							const sha = decodeGitSha(c.sha)
							return {
								id: newCommitRowId(),
								orgId: repository.orgId,
								provider: repository.provider,
								repositoryId: repository.id,
								sha,
								message: c.message,
								authorName: c.authorName,
								authorEmail: c.authorEmail,
								authorLogin: c.authorLogin,
								authorAvatarUrl: c.authorAvatarUrl,
								authoredAt: c.authoredAt,
								committedAt: c.committedAt,
								htmlUrl: c.htmlUrl,
								createdAt: now,
							}
						}),
					catch: (err) =>
						new VcsRepoDecodeError({
							message: err instanceof Error ? err.message : "commit decode failed",
							table: "vcs_commits",
							column: "sha",
						}),
				})
				// Postgres refuses one INSERT ... ON CONFLICT that touches a row twice, and a push
				// payload can list a commit twice. Keep the last copy of each SHA.
				const values = Array.from(new Map(Arr.map(decoded, (v) => [v.sha, v] as const)).values())

				// Upsert the immutable commit rows, refreshing mutable metadata on conflict.
				// Gated on the share-locked repo row (see upsertRepositories): a worker that
				// waited on GitHub across a purge must not reinsert a deleted repo's private
				// commits. Returns 0 when the repo is gone.
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const parent = yield* db.run(lockRepositoryRow(repository.orgId, repository.id))
							if (parent.length === 0) return 0
							yield* Effect.forEach(
								Arr.chunksOf(values, INSERT_CHUNK_SIZE),
								(chunk) =>
									db.run(
										PG.insertInto(VcsCommits)
											.values(chunk)
											.onConflictDoUpdate({
												target: ["repositoryId", "sha"],
												set: (_, excluded) => ({
													message: excluded.message,
													authorName: excluded.authorName,
													authorEmail: excluded.authorEmail,
													authorLogin: excluded.authorLogin,
													authorAvatarUrl: excluded.authorAvatarUrl,
													authoredAt: excluded.authoredAt,
													committedAt: excluded.committedAt,
													htmlUrl: excluded.htmlUrl,
												}),
											}),
									),
								{ discard: true },
							)
							return values.length
						}),
					),
				)
			})

			const findCommitBySha = Effect.fn("VcsRepository.findCommitBySha")(function* (
				orgId: OrgId,
				sha: GitCommitSha,
			) {
				// Joins the owning repo (existence only — no columns read) so a commit
				// orphaned by a purge racing a stale write is unreadable, not leaked.
				const rows = yield* dbRead("vcs_commits")((db) =>
					db.run(
						commitsWithLiveRepo()
							.where(($) => [$.orgId.eq(orgId), $.sha.eq(sha)])
							.limit(1),
					),
				)
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) return Option.none<VcsCommit>()
				const decoded = yield* decodeOne("vcs_commits", row.value, rowToCommit)
				return Option.some(decoded)
			})

			// Bulk sibling of findCommitBySha, for resolving a whole table of deploy
			// rows in one read instead of one per SHA. Unknown SHAs are simply absent
			// from the result — callers fall back to a provider probe for those.
			const findCommitsByShas = Effect.fn("VcsRepository.findCommitsByShas")(function* (
				orgId: OrgId,
				shas: ReadonlyArray<GitCommitSha>,
			) {
				if (shas.length === 0) return Arr.empty<VcsCommit>()
				const rows = yield* dbRead("vcs_commits")((db) =>
					db.run(
						// Same orphan shield as findCommitBySha.
						commitsWithLiveRepo().where(($) => [$.orgId.eq(orgId), $.sha.in_(...new Set(shas))]),
					),
				)
				return yield* Effect.forEach(rows, (row) => decodeOne("vcs_commits", row, rowToCommit))
			})

			// Each repository's newest stored commit after `sinceMs`: the activity order a SHA probe walks.
			const latestCommitAtByRepository = Effect.fn("VcsRepository.latestCommitAtByRepository")(
				function* (orgId: OrgId, sinceMs: number) {
					return yield* dbRead("vcs_commits")((db) =>
						db.run(
							PG.from(VcsCommits)
								.select(($) => ({
									repositoryId: $.repositoryId,
									latestAt: PG.max($.committedAt),
								}))
								.where(($) => [$.orgId.eq(orgId), $.committedAt.gt(sinceMs)])
								.groupBy("repositoryId"),
						),
					)
				},
			)

			// A repo's commits in (afterMs, untilMs], newest first. A repo stores only its
			// tracked branch, so this is what shipped between two deploys of it.
			const listCommitsInWindow = Effect.fn("VcsRepository.listCommitsInWindow")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				window: { readonly afterMs: number; readonly untilMs: number; readonly limit: number },
			) {
				const rows = yield* dbRead("vcs_commits")((db) =>
					db.run(
						commitsWithLiveRepo()
							.where(($) => [
								$.orgId.eq(orgId),
								$.repositoryId.eq(repositoryId),
								$.committedAt.gt(window.afterMs),
								$.committedAt.lte(window.untilMs),
							])
							.orderBy(["committedAt", "desc"])
							.limit(window.limit),
					),
				)
				return yield* Effect.forEach(rows, (row) => decodeOne("vcs_commits", row, rowToCommit))
			})

			// Bulk upsert a repo's branches from a provider listing — just the picker's
			// list of names. `isDefault` is a display hint derived here (the provider is
			// oblivious to it) by matching the repo's `defaultBranch`. Which branch is
			// tracked lives on the repo (`tracked_branch`), not here.
			const upsertBranches = Effect.fn("VcsRepository.upsertBranches")(function* (
				repository: VcsRepo,
				branches: ReadonlyArray<BranchUpsertInput>,
			) {
				if (branches.length === 0) return
				const now = yield* Clock.currentTimeMillis
				const values = yield* Effect.try({
					try: () =>
						Arr.map(branches, (b) => {
							const isDefault = b.name === repository.defaultBranch
							return {
								id: newBranchId(),
								orgId: repository.orgId,
								provider: repository.provider,
								repositoryId: repository.id,
								name: b.name,
								isDefault,
								headSha: b.headSha === null ? null : decodeGitSha(b.headSha),
								createdAt: now,
								updatedAt: now,
							}
						}),
					catch: (err) =>
						new VcsRepoDecodeError({
							message: err instanceof Error ? err.message : "branch decode failed",
							table: "vcs_repository_branches",
							column: "head_sha",
						}),
				})
				// Gated on the share-locked repo row (see upsertRepositories) so a stale
				// worker cannot repopulate the picker of a purged repo.
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const parent = yield* db.run(lockRepositoryRow(repository.orgId, repository.id))
							if (parent.length === 0) return
							yield* Effect.forEach(
								Arr.chunksOf(values, INSERT_CHUNK_SIZE),
								(chunk) =>
									db.run(
										PG.insertInto(VcsRepositoryBranches)
											.values(chunk)
											.onConflictDoUpdate({
												target: ["repositoryId", "name"],
												set: (_, excluded) => ({
													isDefault: excluded.isDefault,
													headSha: excluded.headSha,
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

			// Resolve a branch by name, creating it if absent (a push can surface a branch
			// the picker hasn't listed yet, keeping it selectable). `isDefault` is the
			// display hint derived from the repo's default branch; `head_sha` is left
			// untouched on an existing row.
			const getOrCreateBranch = Effect.fn("VcsRepository.getOrCreateBranch")(function* (
				repository: VcsRepo,
				name: string,
			) {
				const now = yield* Clock.currentTimeMillis
				const isDefault = name === repository.defaultBranch
				const id = newBranchId()
				const rows = yield* dbRead("vcs_repository_branches")((db) =>
					db.run(
						PG.insertInto(VcsRepositoryBranches)
							.values({
								id,
								orgId: repository.orgId,
								provider: repository.provider,
								repositoryId: repository.id,
								name,
								isDefault,
								headSha: null,
								createdAt: now,
								updatedAt: now,
							})
							.onConflictDoUpdate({
								target: ["repositoryId", "name"],
								set: (_, excluded) => ({
									isDefault: excluded.isDefault,
									updatedAt: excluded.updatedAt,
								}),
							})
							.returning(),
					),
				)
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) {
					return yield* new VcsRepoPersistenceError({ message: "Branch upsert returned no row" })
				}
				return yield* decodeOne("vcs_repository_branches", row.value, rowToBranch)
			})

			const listBranchesByRepository = Effect.fn("VcsRepository.listBranchesByRepository")(function* (
				repositoryId: VcsRepositoryId,
			) {
				const rows = yield* dbRead("vcs_repository_branches")((db) =>
					db.run(
						PG.from(VcsRepositoryBranches)
							.select()
							.where(($) => [$.repositoryId.eq(repositoryId)]),
					),
				)
				return yield* decodeAll("vcs_repository_branches", rows, rowToBranch)
			})

			// Retarget the repo's single tracked branch: point `tracked_branch` at the new
			// branch AND wipe stored commits (they were the old branch's history). Leaves
			// `sync_status`/`last_synced_at` untouched — the sync engine owns those
			// transitions for the subsequent backfill. The update + commit-wipe run as one
			// atomic batch so we never point at the new branch while still holding old commits.
			const changeTrackedBranch = Effect.fn("VcsRepository.changeTrackedBranch")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				branch: string,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* db.run(
								PG.update(VcsRepositories)
									.set({ trackedBranch: branch, updatedAt: now })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)]),
							)
							// Org-scope the commit wipe too: without it, an id belonging to
							// another org would no-op the update but still delete that org's
							// commits. Mirrors the org-scoped delete in purgeRepository.
							yield* db.run(
								PG.deleteFrom(VcsCommits).where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(repositoryId),
								]),
							)
						}),
					),
				)
			})

			// The pull request review opt-in. Org-scoped like every other write here so
			// a repository id from another tenant no-ops.
			const setPrReviewEnabled = Effect.fn("VcsRepository.setPrReviewEnabled")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				enabled: boolean,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(VcsRepositories)
							.set({ prReviewEnabled: enabled, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)]),
					),
				)
			})

			// The opt-in for several repositories at once; the ids not in the org change nothing.
			const setPrReviewEnabledMany = Effect.fn("VcsRepository.setPrReviewEnabledMany")(function* (
				orgId: OrgId,
				repositoryIds: Arr.NonEmptyReadonlyArray<VcsRepositoryId>,
				enabled: boolean,
			) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(VcsRepositories)
							.set({ prReviewEnabled: enabled, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...new Set(repositoryIds))]),
					),
				)
			})

			// Counts one pull request opened on the repository, on the UTC day of `atMs`.
			const recordPullRequestOpened = Effect.fn("VcsRepository.recordPullRequestOpened")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				atMs: number,
			) {
				const day = startOfUtcDay(atMs)
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(VcsRepositoryPrActivity)
							.values({ orgId, repositoryId, day, opened: 1 })
							.onConflictDoUpdate({
								target: ["repositoryId", "day"],
								set: ($) => ({ opened: $.opened.add(1) }),
							}),
					),
				)
			})

			// Pull requests opened per repository on the UTC days from `sinceMs`'s day on.
			const pullRequestsOpenedByRepository = Effect.fn("VcsRepository.pullRequestsOpenedByRepository")(
				function* (orgId: OrgId, sinceMs: number) {
					const rows = yield* dbRead("vcs_repository_pr_activity")((db) =>
						db.run(
							PG.from(VcsRepositoryPrActivity)
								.select(($) => ({ repositoryId: $.repositoryId, opened: PG.sum($.opened) }))
								.where(($) => [$.orgId.eq(orgId), $.day.gte(startOfUtcDay(sinceMs))])
								.groupBy("repositoryId"),
						),
					)
					return new Map(Arr.map(rows, (row) => [row.repositoryId, row.opened ?? 0] as const))
				},
			)

			// A repository's review settings. A stored value that no longer decodes (a field renamed
			// since) reads as the defaults rather than failing every review of the repository.
			const getPrReviewConfig = Effect.fn("VcsRepository.getPrReviewConfig")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(VcsRepositories)
							// Read raw, so a stale value reaches the lenient decode below instead of failing the row.
							.select(($) => ({ config: PG.undecoded($.prReviewConfig) }))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
							.limit(1),
					),
				)
				return Option.getOrElse(
					decodePrReviewConfig(rows[0]?.config ?? {}),
					() => new PrReviewRepositoryConfig({}),
				)
			})

			// Several repositories' review settings in one read; ids outside the org are absent.
			const getPrReviewConfigs = Effect.fn("VcsRepository.getPrReviewConfigs")(function* (
				orgId: OrgId,
				repositoryIds: ReadonlyArray<VcsRepositoryId>,
			) {
				if (repositoryIds.length === 0) return new Map<VcsRepositoryId, PrReviewRepositoryConfig>()
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(VcsRepositories)
							.select(($) => ({ id: $.id, config: PG.undecoded($.prReviewConfig) }))
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...new Set(repositoryIds))]),
					),
				)
				return new Map(
					Arr.map(
						rows,
						(row) =>
							[
								row.id,
								Option.getOrElse(
									decodePrReviewConfig(row.config ?? {}),
									() => new PrReviewRepositoryConfig({}),
								),
							] as const,
					),
				)
			})

			const setPrReviewConfig = Effect.fn("VcsRepository.setPrReviewConfig")(function* (
				orgId: OrgId,
				repositoryId: VcsRepositoryId,
				config: PrReviewRepositoryConfig,
			) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(VcsRepositories)
							.set({ prReviewConfig: config, updatedAt: now })
							.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
							.returning("id"),
					),
				)
				return rows.length > 0
			})

			const getPrReviewSettings = Effect.fn("VcsRepository.getPrReviewSettings")(function* (
				orgId: OrgId,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviewSettings)
							.select(($) => ({ model: $.model, defaults: PG.undecoded($.defaults) }))
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)
				// Each field decodes on its own: a model dropped from the catalog keeps the defaults.
				const model = decodePrReviewModel(rows[0]?.model)
				const defaults = decodePrReviewConfig(rows[0]?.defaults ?? {})
				return new PrReviewOrgSettings({
					...(Option.isSome(model) ? { model: model.value } : undefined),
					...(Option.isSome(defaults) ? { defaults: defaults.value } : undefined),
				})
			})

			// Whether a repository that is reviewed turns automatic approval on in its own settings.
			const anyReviewedRepositoryAutoApproves = Effect.fn(
				"VcsRepository.anyReviewedRepositoryAutoApproves",
			)(function* (orgId: OrgId) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(VcsRepositories)
							.select(($) => ({ config: PG.undecoded($.prReviewConfig) }))
							.where(($) => [$.orgId.eq(orgId), $.prReviewEnabled.eq(true)]),
					),
				)
				return Arr.some(rows, (row) =>
					Option.exists(
						decodePrReviewConfig(row.config ?? {}),
						(config) => config.autoApprove === true,
					),
				)
			})

			// What a review of the repository runs with: its own settings over the organization's.
			const getEffectivePrReviewConfig = Effect.fn("VcsRepository.getEffectivePrReviewConfig")(
				function* (orgId: OrgId, repositoryId: VcsRepositoryId) {
					const [settings, config] = yield* Effect.all(
						[getPrReviewSettings(orgId), getPrReviewConfig(orgId, repositoryId)],
						{ concurrency: 2 },
					)
					return mergePrReviewConfig(settings.defaults, config)
				},
			)

			const setPrReviewSettings = Effect.fn("VcsRepository.setPrReviewSettings")(function* (
				orgId: OrgId,
				settings: PrReviewOrgSettings,
				updatedBy: UserId,
			) {
				const now = yield* Clock.currentTimeMillis
				const values = {
					model: settings.model ?? null,
					defaults: settings.defaults ?? null,
					updatedAt: now,
					updatedBy,
				}
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(PrReviewSettings)
							.values({ orgId, ...values })
							.onConflictDoUpdate({ target: ["orgId"], set: values }),
					),
				)
			})

			// Drop the branch rows by id (their repo keeps its commits — a branch is just
			// a name in the picker now).
			const deleteBranchesByIds = (ids: ReadonlyArray<VcsBranchId>) =>
				Effect.gen(function* () {
					if (ids.length === 0) return
					yield* Effect.forEach(
						Arr.chunksOf(ids, INARRAY_CHUNK_SIZE),
						(chunk) =>
							dbExecute((db) =>
								db.run(
									PG.deleteFrom(VcsRepositoryBranches).where(($) => [$.id.in_(...chunk)]),
								),
							),
						{ discard: true },
					)
				})

			// Reconcile branch deletions after a full re-list: hard-delete local branch
			// rows absent from the provider's set, returning their names so the caller can
			// detect whether the tracked branch vanished. When the listing was truncated
			// at the page cap, skip deletion (absence isn't authoritative) and report none.
			const reconcileBranchDeletions = Effect.fn("VcsRepository.reconcileBranchDeletions")(function* (
				repositoryId: VcsRepositoryId,
				remoteNames: ReadonlySet<string>,
				options: { readonly truncated: boolean },
			) {
				if (options.truncated) return Arr.empty<string>()
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(VcsRepositoryBranches)
							.select("id", "name")
							.where(($) => [$.repositoryId.eq(repositoryId)]),
					),
				)
				const stale = Arr.filter(rows, (r) => !remoteNames.has(r.name))
				yield* deleteBranchesByIds(Arr.map(stale, (r) => r.id))
				const staleNames: ReadonlyArray<string> = Arr.map(stale, (r) => r.name)
				return staleNames
			})

			// Delete a single branch by name (a `delete` webhook), returning whether a row
			// was actually removed so the caller can react if it was the tracked branch.
			const deleteBranch = Effect.fn("VcsRepository.deleteBranch")(function* (
				repositoryId: VcsRepositoryId,
				name: string,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(VcsRepositoryBranches)
							.select("id")
							.where(($) => [$.repositoryId.eq(repositoryId), $.name.eq(name)])
							.limit(1),
					),
				)
				const id = rows[0]?.id
				if (id === undefined) return false
				yield* deleteBranchesByIds([id])
				return true
			})

			// Remove an installation and everything beneath it (its repositories and
			// their commits). The dashboard disconnect flow uses this: severing the
			// integration must not strand the org's repos/commits in the VCS tables.
			// Idempotent — re-running drops whatever still remains.
			const purgeInstallation = Effect.fn("VcsRepository.purgeInstallation")(function* (
				orgId: OrgId,
				installationId: VcsInstallationId,
			) {
				// One atomic transaction, PARENTS FIRST: the installation, then its repos,
				// then their branches + commits (chunked under the bind-variable cap). With
				// the share-lock gates in the upserts, an in-flight sync either commits
				// before a parent delete (its rows are swept below) or writes nothing. The
				// repo-id read happens INSIDE the transaction, after the installation
				// delete, so a repo created moments earlier is swept rather than escaping.
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const installations = yield* db.run(
								PG.deleteFrom(VcsInstallations)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(installationId)])
									.returning("sourceId"),
							)
							yield* deleteSourcesOf(db, orgId, installations)
							const repoRows = yield* db.run(
								PG.from(VcsRepositories)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.installationId.eq(installationId)]),
							)
							const repoIds = Arr.map(repoRows, (r) => r.id)
							yield* db.run(
								PG.deleteFrom(VcsRepositories).where(($) => [
									$.orgId.eq(orgId),
									$.installationId.eq(installationId),
								]),
							)
							const chunks = Arr.chunksOf(repoIds, INARRAY_CHUNK_SIZE)
							yield* Effect.forEach(
								chunks,
								(chunk) =>
									db.run(
										PG.deleteFrom(VcsRepositoryBranches).where(($) => [
											$.repositoryId.in_(...chunk),
										]),
									),
								{ discard: true },
							)
							yield* Effect.forEach(
								chunks,
								(chunk) =>
									db.run(
										PG.deleteFrom(VcsCommits).where(($) => [
											$.repositoryId.in_(...chunk),
										]),
									),
								{ discard: true },
							)
							yield* Effect.forEach(
								chunks,
								(chunk) =>
									db.run(
										PG.deleteFrom(VcsRepositoryPrActivity).where(($) => [
											$.repositoryId.in_(...chunk),
										]),
									),
								{ discard: true },
							)
						}),
					),
				)
			})

			return {
				resolveInstallation,
				getInstallationById,
				listInstallationsByOrg,
				listAllInstallations,
				upsertInstallation,
				finishRepositoryDiscovery,
				markInstallationStatus,
				transitionInstallationStatus,
				setCiTracesEnabled,
				setAuditLogEnabled,
				setAuditCategories,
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
				upsertCommits,
				findCommitBySha,
				findCommitsByShas,
				latestCommitAtByRepository,
				listCommitsInWindow,
				upsertBranches,
				getOrCreateBranch,
				listBranchesByRepository,
				changeTrackedBranch,
				setPrReviewEnabled,
				setPrReviewEnabledMany,
				recordPullRequestOpened,
				pullRequestsOpenedByRepository,
				getPrReviewConfig,
				getPrReviewConfigs,
				setPrReviewConfig,
				getEffectivePrReviewConfig,
				anyReviewedRepositoryAutoApproves,
				getPrReviewSettings,
				setPrReviewSettings,
				reconcileBranchDeletions,
				deleteBranch,
				purgeInstallation,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
