import { randomUUID } from "node:crypto"
import {
	type OrgId,
	type UserId,
	VcsInstallation,
	VcsInstallationId,
	type VcsInstallStatus,
	type VcsProviderId,
	type VcsRepoSelection,
	VcsRepoPersistenceError,
	type VcsAccountType,
	type VcsRepositoryDiscovery,
} from "@maple/domain/http"
import { GITHUB_AUDIT_CATEGORIES, type GithubAuditCategoryChanges } from "@maple/domain/github-audit"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	VcsCommits,
	VcsInstallations,
	VcsRepositoryBranches,
	VcsRepositoryPrActivity,
	type VcsInstallationRow,
	VcsRepositories,
} from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Number as N, Option, Schema } from "effect"
import {
	deleteSourcesOf,
	upsertWithSource,
	integrationSourceName,
} from "@maple/backend-core/org/integration-sources"
import {
	decideInstallationStatus,
	type InstallationStatusEvent,
	type InstallationStatusTransition,
} from "./installation-status"
import {
	INARRAY_CHUNK_SIZE,
	decodeInstallation,
	decodeAll,
	decodeOne,
	type VcsPersistence,
} from "./vcs-persistence"
import { type SyncHealth } from "./sync-health"

const newInstallationId = () => Schema.decodeSync(VcsInstallationId)(randomUUID())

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

export const makeInstallationStore = (
	{ dbExecute, dbRead }: VcsPersistence,
	{ reportInstallationStatus }: Pick<SyncHealth, "reportInstallationStatus">,
) => {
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
	// Untraced: one row read, whose statement span stays. Every queued job starts with it.
	const resolveInstallation = Effect.fnUntraced(function* (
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
		const rows = yield* dbRead("vcs_installations")((db) => db.run(PG.from(VcsInstallations).select()))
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
			const suspendedAt = changes ? (decision.status === "suspended" ? now : null) : current.suspendedAt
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
			if (changes) yield* reportInstallationStatus(installationId, decision.status, updated, now)
			return Option.some({ applied: true, status: decision.status, suspendedAt })
		})

	/** Applies a status event in event order, so a retried or reordered job can't undo a newer one. */
	const transitionInstallationStatus = Effect.fn("VcsRepository.transitionInstallationStatus")(function* (
		installationId: VcsInstallationId,
		event: InstallationStatusEvent,
		eventAt: number,
	) {
		return yield* attemptStatusTransition(installationId, event, eventAt, 3)
	})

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
							db.run(PG.deleteFrom(VcsCommits).where(($) => [$.repositoryId.in_(...chunk)])),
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
		purgeInstallation,
	}
}
