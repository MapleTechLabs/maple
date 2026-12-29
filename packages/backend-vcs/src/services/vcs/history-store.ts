import { randomUUID } from "node:crypto"
import {
	type BranchUpsertInput,
	type CommitUpsertInput,
	GitCommitSha,
	type OrgId,
	VcsBranch,
	VcsBranchId,
	VcsCommit,
	VcsCommitRowId,
	VcsRepo,
	VcsRepoDecodeError,
	VcsRepoPersistenceError,
	VcsRepositoryId,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	VcsCommits,
	VcsRepositoryBranches,
	type VcsCommitRow,
	type VcsRepositoryBranchRow,
	VcsRepositories,
} from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Number as Num, Option, Schema } from "effect"
import {
	INARRAY_CHUNK_SIZE,
	INSERT_CHUNK_SIZE,
	decodeAll,
	decodeOne,
	type VcsPersistence,
} from "./vcs-persistence"

const decodeCommit = Schema.decodeUnknownSync(VcsCommit)
const decodeBranch = Schema.decodeUnknownSync(VcsBranch)
// Validate the SHA shape via the branded type (the regex lives only there);
// a malformed SHA throws and is caught into a VcsRepoDecodeError on write.
const decodeGitSha = Schema.decodeUnknownSync(GitCommitSha)
const newCommitRowId = () => Schema.decodeSync(VcsCommitRowId)(randomUUID())
const newBranchId = () => Schema.decodeSync(VcsBranchId)(randomUUID())

// Share-lock a repository row for the child upserts' purge gate (see upsertRepositories).
const lockRepositoryRow = (orgId: OrgId, repositoryId: VcsRepositoryId) =>
	PG.from(VcsRepositories)
		.select("id", "trackedBranch", "defaultBranch")
		.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
		.forShare()

// Every commit column, joined to its owning repo (existence only) so a commit
// orphaned by a purge racing a stale write is unreadable.
const commitsWithLiveRepo = () =>
	PG.from(VcsCommits)
		.innerJoin(VcsRepositories, "r", (commit, repo) => commit.repositoryId.eq(repo.id))
		.select()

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

/** Cap each `vcs_commits` INSERT chunk by both row count and estimated bytes so large messages never drop Hyperdrive connections. */
export const COMMIT_INSERT_MAX_ROWS = 200
export const COMMIT_INSERT_MAX_BYTES = 256_000

const estimateCommitRowBytes = (row: {
	readonly message: string
	readonly authorName: string | null
	readonly authorEmail: string | null
	readonly authorLogin: string | null
	readonly authorAvatarUrl: string | null
	readonly htmlUrl: string
}): number =>
	Num.sum(
		Num.sum(
			Num.sum(Buffer.byteLength(row.message), Buffer.byteLength(row.htmlUrl)),
			Num.sum(
				row.authorName === null ? 0 : Buffer.byteLength(row.authorName),
				row.authorEmail === null ? 0 : Buffer.byteLength(row.authorEmail),
			),
		),
		Num.sum(
			Num.sum(
				row.authorLogin === null ? 0 : Buffer.byteLength(row.authorLogin),
				row.authorAvatarUrl === null ? 0 : Buffer.byteLength(row.authorAvatarUrl),
			),
			256,
		),
	)

/** The columns an upsert refreshes on a commit that is already stored. */
const COMMIT_REFRESHED_COLUMNS = [
	"message",
	"authorName",
	"authorEmail",
	"authorLogin",
	"authorAvatarUrl",
	"authoredAt",
	"committedAt",
	"htmlUrl",
] as const satisfies ReadonlyArray<keyof VcsCommitRow>

type CommitContent = Pick<VcsCommitRow, (typeof COMMIT_REFRESHED_COLUMNS)[number]>

const sameCommitContent = (stored: CommitContent, incoming: CommitContent): boolean =>
	Arr.every(COMMIT_REFRESHED_COLUMNS, (column) => stored[column] === incoming[column])

/** Split commit upsert rows into bounded batches, always placing at least one row per batch. */
export const chunkCommitRows = <
	Row extends {
		readonly message: string
		readonly authorName: string | null
		readonly authorEmail: string | null
		readonly authorLogin: string | null
		readonly authorAvatarUrl: string | null
		readonly htmlUrl: string
	},
>(
	rows: ReadonlyArray<Row>,
	maxRows: number = COMMIT_INSERT_MAX_ROWS,
	maxBytes: number = COMMIT_INSERT_MAX_BYTES,
): Array<Array<Row>> => {
	const chunks: Array<Array<Row>> = []
	let current: Array<Row> = []
	let currentBytes = 0
	for (const row of rows) {
		const rowBytes = estimateCommitRowBytes(row)
		if (current.length > 0 && (current.length >= maxRows || Num.sum(currentBytes, rowBytes) > maxBytes)) {
			chunks.push(current)
			current = []
			currentBytes = 0
		}
		current.push(row)
		currentBytes = Num.sum(currentBytes, rowBytes)
	}
	if (current.length > 0) chunks.push(current)
	return chunks
}

export const makeHistoryStore = ({ dbExecute, dbRead }: VcsPersistence) => {
	// Persist commits for an already-resolved repository. Commits belong to the
	// repo only (no commit↔branch link — a repo tracks one branch at a time).
	// Idempotent: upsert on (repository_id, sha). The commit row denormalizes
	// org/provider for the dashboard's (org_id, sha) lookup.
	// With `expected`, nothing is written once the repo tracks another branch.
	const upsertCommits = Effect.fn("VcsRepository.upsertCommits")(function* (
		repository: VcsRepo,
		commits: ReadonlyArray<CommitUpsertInput>,
		expected?: { readonly trackedBranch: string },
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
		// commits. Returns 0 when the repo is gone or no longer tracks the expected branch.
		return yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const [parent] = yield* db.run(lockRepositoryRow(repository.orgId, repository.id))
					if (parent === undefined) return 0
					if (
						expected !== undefined &&
						(parent.trackedBranch ?? parent.defaultBranch) !== expected.trackedBranch
					) {
						return 0
					}
					// One commit writer per repository at a time, so the comparison below never reads rows a
					// concurrent push is about to replace.
					yield* db.execute(
						Orm.sql`select pg_advisory_xact_lock(hashtext(${repository.id}), hashtext('vcs_commits'))`,
					)
					// The scheduled sync re-reads 90 days of commits, nearly all stored already. Filter here,
					// not with a WHERE on the conflict: that still locks, and so writes, every row it skips.
					const stored = yield* Effect.forEach(Arr.chunksOf(values, INARRAY_CHUNK_SIZE), (chunk) =>
						db.run(
							PG.from(VcsCommits)
								.select("sha", ...COMMIT_REFRESHED_COLUMNS)
								.where(($) => [
									$.repositoryId.eq(repository.id),
									$.sha.in_(...Arr.map(chunk, (row) => row.sha)),
								]),
						),
					)
					const storedBySha = new Map(
						Arr.map(Arr.flatten(stored), (row) => [row.sha, row] as const),
					)
					const changed = Arr.filter(values, (row) => {
						const existing = storedBySha.get(row.sha)
						return existing === undefined || !sameCommitContent(existing, row)
					})
					yield* Effect.annotateCurrentSpan({ "vcs.commits.written": changed.length })
					yield* Effect.forEach(
						chunkCommitRows(changed),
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
	const latestCommitAtByRepository = Effect.fn("VcsRepository.latestCommitAtByRepository")(function* (
		orgId: OrgId,
		sinceMs: number,
	) {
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
	})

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
	// untouched on an existing row. Gated on the share-locked repo row so a stale
	// worker cannot repopulate the picker of a purged repo; returns None when absent.
	const getOrCreateBranch = Effect.fn("VcsRepository.getOrCreateBranch")(function* (
		repository: VcsRepo,
		name: string,
	) {
		const now = yield* Clock.currentTimeMillis
		const isDefault = name === repository.defaultBranch
		const id = newBranchId()
		const result = yield* dbRead("vcs_repository_branches")((db) =>
			db.transaction(
				Effect.gen(function* () {
					const parent = yield* db.run(lockRepositoryRow(repository.orgId, repository.id))
					if (parent.length === 0) return { _tag: "purged" as const }
					const rows = yield* db.run(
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
					)
					return { _tag: "upserted" as const, row: Option.fromNullishOr(rows[0]) }
				}),
			),
		)
		if (result._tag === "purged") return Option.none<VcsBranch>()
		if (Option.isNone(result.row)) {
			return yield* new VcsRepoPersistenceError({ message: "Branch upsert returned no row" })
		}
		const branch = yield* decodeOne("vcs_repository_branches", result.row.value, rowToBranch)
		return Option.some(branch)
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
	// With `expected`, nothing changes unless that is still the stored choice. Answers whether it was.
	const changeTrackedBranch = Effect.fn("VcsRepository.changeTrackedBranch")(function* (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		branch: string,
		expected?: { readonly trackedBranch: string | null },
	) {
		const now = yield* Clock.currentTimeMillis
		return yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const updated = yield* db.run(
						PG.update(VcsRepositories)
							.set({ trackedBranch: branch, updatedAt: now })
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(repositoryId),
								...(expected === undefined
									? []
									: [
											expected.trackedBranch === null
												? $.trackedBranch.isNull()
												: $.trackedBranch.eq(expected.trackedBranch),
										]),
							])
							.returning("id"),
					)
					// Another org's id, or a choice made meanwhile, leaves the commits too.
					if (updated.length === 0) return false
					yield* db.run(
						PG.deleteFrom(VcsCommits).where(($) => [
							$.orgId.eq(orgId),
							$.repositoryId.eq(repositoryId),
						]),
					)
					return true
				}),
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
						db.run(PG.deleteFrom(VcsRepositoryBranches).where(($) => [$.id.in_(...chunk)])),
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

	return {
		upsertCommits,
		findCommitBySha,
		findCommitsByShas,
		latestCommitAtByRepository,
		listCommitsInWindow,
		upsertBranches,
		getOrCreateBranch,
		listBranchesByRepository,
		changeTrackedBranch,
		reconcileBranchDeletions,
		deleteBranch,
	}
}
