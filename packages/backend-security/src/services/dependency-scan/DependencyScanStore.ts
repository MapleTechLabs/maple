/**
 * Postgres persistence for the dependency scanner: scans, the vulnerable packages each one found,
 * and the findings a default-branch head reconciles. Every method takes the org and filters by it.
 */
import type { AdvisorySeverity, PackageEcosystem } from "@maple/domain/package-advisories"
import {
	DependencyFindingId,
	DependencyScanId,
	type DependencyFindingStatus,
	type DependencyFindingTriageStatus,
	type DependencyRelation,
	type DependencyScanLockfile,
	type DependencyScanTrigger,
} from "@maple/domain/dependency-scan"
import type { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import type { OrgId, UserId } from "@maple/primitives"
import {
	DependencyFindings,
	DependencyScanMatches,
	DependencyScans,
	type DependencyFindingRow,
	type DependencyScanMatchRow,
	type DependencyScanRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Predicate,
	Schema,
	String as Str,
	Record as Rec,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { abandonedScan, failedScan, makeScanLifecycle, newerCompletedScan } from "../security/scan-lifecycle"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"

export class DependencyScanPersistenceError extends Schema.TaggedError<DependencyScanPersistenceError>()(
	"@maple/dependency-scan/DependencyScanPersistenceError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export class DependencyScanNotFoundError extends Schema.TaggedError<DependencyScanNotFoundError>()(
	"@maple/dependency-scan/DependencyScanNotFoundError",
	{ message: Schema.String, scanId: DependencyScanId },
) {}

/** A scan that already completed or failed takes no further writes. */
export class DependencyScanNotRunningError extends Schema.TaggedError<DependencyScanNotRunningError>()(
	"@maple/dependency-scan/DependencyScanNotRunningError",
	{ message: Schema.String, scanId: DependencyScanId },
) {}

export class DependencyFindingNotFoundError extends Schema.TaggedError<DependencyFindingNotFoundError>()(
	"@maple/dependency-scan/DependencyFindingNotFoundError",
	{ message: Schema.String, findingId: DependencyFindingId },
) {}

export interface StartScanInput {
	readonly orgId: OrgId
	readonly repositoryId: VcsRepositoryId
	readonly commitSha: GitCommitSha
	/** The branch scanned; null for a bare commit. */
	readonly ref: string | null
	readonly trigger: DependencyScanTrigger
	/** Whether this scan reconciles the repository's findings. */
	readonly defaultBranchHead: boolean
	/** When the scan first read advisories, if before now; scans of a commit settle in this order. */
	readonly startedAt?: number | undefined
}

/** One vulnerable package version one lockfile pins, matched to one advisory. */
export interface DependencyScanMatchInput {
	readonly lockfilePath: string
	readonly ecosystem: PackageEcosystem
	readonly packageName: string
	readonly version: string
	readonly relation: DependencyRelation
	/** The OSV id. */
	readonly advisoryId: string
	readonly aliases: ReadonlyArray<string>
	readonly severity: AdvisorySeverity
	readonly summary: string | null
	readonly fixedIn: string | null
}

export interface CompleteScanInput {
	readonly orgId: OrgId
	readonly scanId: DependencyScanId
	readonly lockfiles: ReadonlyArray<DependencyScanLockfile>
	readonly packageCount: number
	readonly matches: ReadonlyArray<DependencyScanMatchInput>
	/** Why the matches are not the whole answer; such a scan stores them but reconciles nothing. */
	readonly incomplete?: string | undefined
	/** The OSV answer the matches came from; kept only on a complete scan. */
	readonly advisoryFingerprint?: string | undefined
}

export interface SetFindingStatusInput {
	readonly orgId: OrgId
	readonly id: DependencyFindingId
	readonly status: DependencyFindingTriageStatus
	readonly reason: string | null
	readonly actor: UserId
}

export interface DependencyScanStoreApi {
	readonly startScan: (
		input: StartScanInput,
	) => Effect.Effect<DependencyScanRow, DependencyScanPersistenceError>
	/** Stores the matches and settles the scan in one transaction; a default-branch head reconciles findings. */
	readonly completeScan: (
		input: CompleteScanInput,
	) => Effect.Effect<
		DependencyScanRow,
		DependencyScanPersistenceError | DependencyScanNotFoundError | DependencyScanNotRunningError
	>
	/**
	 * Settles a repository's scans still `running` past `startedBefore` as failed: their worker
	 * died. A scan that settled first is left as it is. Returns how many were failed.
	 */
	readonly failAbandonedScans: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly startedBefore: number
	}) => Effect.Effect<number, DependencyScanPersistenceError>
	/**
	 * Deletes up to `limit` scans of every org started before `startedBefore`, with their matches,
	 * once a newer branch scan of the repository completed. Both go together: a commit still in
	 * production then reads as never scanned and is scanned again, not as free of vulnerabilities.
	 */
	readonly deleteReplacedScans: (input: {
		readonly startedBefore: number
		readonly limit: number
	}) => Effect.Effect<{ readonly scans: number; readonly matches: number }, DependencyScanPersistenceError>
	readonly failScan: (input: {
		readonly orgId: OrgId
		readonly scanId: DependencyScanId
		readonly error: string
	}) => Effect.Effect<
		DependencyScanRow,
		DependencyScanPersistenceError | DependencyScanNotFoundError | DependencyScanNotRunningError
	>
	/** Open ones first, then most severe, then most recently updated. */
	readonly listFindings: (input: {
		readonly orgId: OrgId
		readonly repositoryId?: VcsRepositoryId | undefined
		/** Only these repositories, so the limit is spent on them; an empty list reads nothing. */
		readonly repositoryIds?: ReadonlyArray<VcsRepositoryId> | undefined
		readonly status?: DependencyFindingStatus | undefined
		/** Only findings of this advisory, by its id or an alias (CVE-…, GHSA-…), in any case. */
		readonly advisoryId?: string | undefined
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<DependencyFindingRow>, DependencyScanPersistenceError>
	readonly getFinding: (input: {
		readonly orgId: OrgId
		readonly id: DependencyFindingId
	}) => Effect.Effect<Option.Option<DependencyFindingRow>, DependencyScanPersistenceError>
	readonly setFindingStatus: (
		input: SetFindingStatusInput,
	) => Effect.Effect<DependencyFindingRow, DependencyScanPersistenceError | DependencyFindingNotFoundError>
	/** Newest first. */
	readonly listScans: (input: {
		readonly orgId: OrgId
		readonly repositoryId?: VcsRepositoryId
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<DependencyScanRow>, DependencyScanPersistenceError>
	/** The repository's latest completed scan, optionally at one commit: its lockfile blobs say what changed. */
	readonly latestScan: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly commitSha?: GitCommitSha
		/** Only scans of the tracked branch head (true) or only scans of other commits (false). */
		readonly defaultBranchHead?: boolean
		/** The newest scan whatever its status, not only a completed one. */
		readonly anyStatus?: boolean
	}) => Effect.Effect<Option.Option<DependencyScanRow>, DependencyScanPersistenceError>
	/** Each repository's newest scan of its tracked branch head, any status. */
	readonly latestBranchScans: (input: {
		readonly orgId: OrgId
	}) => Effect.Effect<ReadonlyArray<DependencyScanRow>, DependencyScanPersistenceError>
	readonly scanMatches: (input: {
		readonly orgId: OrgId
		readonly scanId: DependencyScanId
	}) => Effect.Effect<ReadonlyArray<DependencyScanMatchRow>, DependencyScanPersistenceError>
	/** Every scan of these repositories at these commits, any status, newest first. */
	readonly scansAtCommits: (input: {
		readonly orgId: OrgId
		readonly repositoryIds: ReadonlyArray<VcsRepositoryId>
		readonly commitShas: ReadonlyArray<GitCommitSha>
	}) => Effect.Effect<ReadonlyArray<DependencyScanRow>, DependencyScanPersistenceError>
	readonly matchesOfScans: (input: {
		readonly orgId: OrgId
		readonly scanIds: ReadonlyArray<DependencyScanId>
	}) => Effect.Effect<ReadonlyArray<DependencyScanMatchRow>, DependencyScanPersistenceError>
}

const toPersistenceError = makePersistenceErrorMapper(
	DependencyScanPersistenceError,
	"Dependency scan store operation failed",
)

const decodeScanId = Schema.decodeSync(DependencyScanId)

// Byte-identical to `JSON.stringify`, which finding ids hash.
const encodeJsonKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Rows per statement: ~20 binds each keeps one insert far under Postgres's 65,535. */
const WRITE_CHUNK = 1000

const SEVERITY_RANK = {
	critical: 0,
	high: 1,
	medium: 2,
	low: 3,
	unknown: 4,
} satisfies Record<AdvisorySeverity, number>

/** The advisory's own id or one of its aliases, in any case. */
const hasAdvisory = ($: PG.ColumnAccessor<typeof DependencyFindings.columns>, advisoryId: string) => {
	const wanted = Str.toLowerCase(advisoryId)
	const aliased = PG.sql(
		PG.bool,
	)`exists (select 1 from jsonb_array_elements_text(${$.aliases}) as alias where lower(alias) = ${wanted})`
	return PG.or(PG.lower($.advisoryId).eq(wanted), aliased.eq(true))
}

const RELATION_RANK = {
	direct: 0,
	dev: 1,
	transitive: 2,
	unknown: 3,
} satisfies Record<DependencyRelation, number>

/** SHA-256 of `text` as lowercase hex, through Web Crypto so it runs in Workers and Node. */
const sha256Hex = (text: string) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
		Effect.map((digest) =>
			Arr.join(
				Array.from(new Uint8Array(digest), (byte) => Str.padStart(2, "0")(byte.toString(16))),
				"",
			),
		),
	)

/** The finding's id from its key, so a replayed or concurrent scan lands on the same row. */
const findingId = (orgId: OrgId, repositoryId: VcsRepositoryId, match: DependencyScanMatchInput) =>
	sha256Hex(
		encodeJsonKey([
			orgId,
			repositoryId,
			match.lockfilePath,
			match.ecosystem,
			match.packageName,
			match.advisoryId,
		]),
	).pipe(Effect.map((hex) => Schema.decodeSync(DependencyFindingId)(Str.slice(0, 32)(hex))))

const findingKey = (match: DependencyScanMatchInput) =>
	encodeJsonKey([match.lockfilePath, match.ecosystem, match.packageName, match.advisoryId])

/**
 * OSV can later link a new record to an advisory a finding already tracks (a GO- entry gains its
 * GHSA). A match whose ids overlap a known finding of the same package keeps that finding's id,
 * so it is not closed and reopened under a new one, losing its triage.
 */
const keepKnownAdvisoryId = (
	match: DependencyScanMatchInput,
	known: ReadonlyArray<
		Pick<DependencyFindingRow, "lockfilePath" | "ecosystem" | "packageName" | "advisoryId" | "aliases">
	>,
): DependencyScanMatchInput => {
	const names = new Set([match.advisoryId, ...match.aliases])
	const samePackage = Arr.filter(
		known,
		(finding) =>
			finding.lockfilePath === match.lockfilePath &&
			finding.ecosystem === match.ecosystem &&
			finding.packageName === match.packageName,
	)
	// An exact id wins; an alias overlap only renames a match no finding tracks by its own id.
	const found = Option.orElse(
		Arr.findFirst(samePackage, (finding) => finding.advisoryId === match.advisoryId),
		() =>
			Arr.findFirst(samePackage, (finding) =>
				Arr.some([finding.advisoryId, ...finding.aliases], (name) => names.has(name)),
			),
	)
	if (Option.isNone(found) || found.value.advisoryId === match.advisoryId) return match
	const same = found.value
	return {
		...match,
		advisoryId: same.advisoryId,
		aliases: Arr.filter([...names], (name) => name !== same.advisoryId).sort(),
	}
}

const matchKey = (match: DependencyScanMatchInput) =>
	encodeJsonKey([match.lockfilePath, match.ecosystem, match.packageName, match.version, match.advisoryId])

const firstNonNull = (values: ReadonlyArray<string | null>) =>
	Option.getOrNull(Arr.findFirst(values, Predicate.isNotNull))

/** One finding's fields from the matches that share its key: every version, the worst severity. */
const aggregate = (matches: Arr.NonEmptyReadonlyArray<DependencyScanMatchInput>) => ({
	head: matches[0],
	aliases: Arr.sort(Arr.dedupe(Arr.flatMap(matches, (match) => match.aliases)), Order.String),
	versions: Arr.sort(Arr.dedupe(Arr.map(matches, (match) => match.version)), Order.String),
	severity: Arr.reduce(matches, matches[0].severity, (worst, match) =>
		SEVERITY_RANK[match.severity] < SEVERITY_RANK[worst] ? match.severity : worst,
	),
	relation: Arr.reduce(matches, matches[0].relation, (strongest, match) =>
		RELATION_RANK[match.relation] < RELATION_RANK[strongest] ? match.relation : strongest,
	),
	summary: firstNonNull(Arr.map(matches, (match) => match.summary)),
	fixedIn: firstNonNull(Arr.map(matches, (match) => match.fixedIn)),
})

/** The org's scan, locked for the caller's transaction; fails when it is missing or already settled. */
const { runningRow, settledRow } = makeScanLifecycle(
	"Dependency",
	DependencyScanNotFoundError,
	DependencyScanNotRunningError,
	DependencyScanPersistenceError,
)

const lockRunningScan = (db: MapleDb, orgId: OrgId, scanId: DependencyScanId) =>
	Effect.gen(function* () {
		const rows = yield* db.run(
			PG.from(DependencyScans)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(scanId)])
				.limit(1)
				.forUpdate(),
		)
		return yield* runningRow(rows, scanId)
	})

type FindingGroup = ReturnType<typeof aggregate> & { readonly id: DependencyFindingId }

/**
 * Brings the repository's findings in line with a default-branch head scan: matched keys open (a
 * `fixed` one reopens, a triaged one keeps its status), and open ones no longer matched are fixed
 * unless their lockfile could not be read this time.
 */
const reconcileFindings = (
	db: MapleDb,
	scan: DependencyScanRow,
	lockfiles: ReadonlyArray<DependencyScanLockfile>,
	groups: ReadonlyArray<FindingGroup>,
	now: number,
) =>
	Effect.gen(function* () {
		const orgId = scan.orgId
		const open = yield* db.run(
			PG.from(DependencyFindings)
				.select("id", "lockfilePath", "ecosystem", "packageName", "advisoryId", "aliases")
				.where(($) => [$.orgId.eq(orgId), $.repositoryId.eq(scan.repositoryId), $.status.eq("open")]),
		)
		yield* Effect.forEach(Arr.chunksOf(groups, WRITE_CHUNK), (chunk) =>
			db.run(
				PG.insertInto(DependencyFindings)
					.values(
						Arr.map(chunk, (group) => ({
							id: group.id,
							orgId,
							repositoryId: scan.repositoryId,
							lockfilePath: group.head.lockfilePath,
							ecosystem: group.head.ecosystem,
							packageName: group.head.packageName,
							advisoryId: group.head.advisoryId,
							aliases: group.aliases,
							severity: group.severity,
							summary: group.summary,
							versions: group.versions,
							fixedIn: group.fixedIn,
							relation: group.relation,
							status: "open" as const,
							firstSeenScanId: scan.id,
							lastSeenScanId: scan.id,
							firstSeenSha: scan.commitSha,
							lastSeenSha: scan.commitSha,
							fixedScanId: null,
							fixedSha: null,
							createdAt: now,
							updatedAt: now,
						})),
					)
					.onConflictDoUpdate({
						target: ["repositoryId", "lockfilePath", "ecosystem", "packageName", "advisoryId"],
						set: ($, excluded) => ({
							aliases: excluded.aliases,
							severity: excluded.severity,
							summary: excluded.summary,
							versions: excluded.versions,
							fixedIn: excluded.fixedIn,
							relation: excluded.relation,
							lastSeenScanId: excluded.lastSeenScanId,
							lastSeenSha: excluded.lastSeenSha,
							updatedAt: excluded.updatedAt,
							status: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(DependencyFindings.columns.status, "open"),
									],
								],
								$.status,
							),
							fixedScanId: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(DependencyFindings.columns.fixedScanId, null),
									],
								],
								$.fixedScanId,
							),
							fixedSha: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(DependencyFindings.columns.fixedSha, null),
									],
								],
								$.fixedSha,
							),
						}),
						where: ($) => $.orgId.eq(orgId),
					}),
			),
		)
		// A lockfile that failed, was too large or unsupported says nothing about its findings.
		const lockfileStatus = new Map(Arr.map(lockfiles, (lockfile) => [lockfile.path, lockfile.status]))
		const matched = new Set(Arr.map(groups, (group) => group.id))
		// A finding OSV now lists only as another advisory's alias is still matched, not fixed.
		const matchedNames = Arr.map(groups, (group) => ({
			key: encodeJsonKey([group.head.lockfilePath, group.head.ecosystem, group.head.packageName]),
			names: new Set([group.head.advisoryId, ...group.aliases]),
		}))
		const namedByMatch = (row: (typeof open)[number]) => {
			const key = encodeJsonKey([row.lockfilePath, row.ecosystem, row.packageName])
			return Arr.some(
				matchedNames,
				(group) =>
					group.key === key &&
					Arr.some([row.advisoryId, ...row.aliases], (name) => group.names.has(name)),
			)
		}
		const fixedIds = Arr.map(
			Arr.filter(
				Arr.filter(open, (row) => !matched.has(row.id) && !namedByMatch(row)),
				(row) => {
					const status = lockfileStatus.get(row.lockfilePath)
					return status === undefined || status === "parsed"
				},
			),
			(row) => row.id,
		)
		yield* Effect.forEach(Arr.chunksOf(fixedIds, WRITE_CHUNK), (chunk) =>
			db.run(
				PG.update(DependencyFindings)
					.set({ status: "fixed", fixedScanId: scan.id, fixedSha: scan.commitSha, updatedAt: now })
					.where(($) => [$.orgId.eq(orgId), $.status.eq("open"), $.id.in_(...chunk)]),
			),
		)
	})

export class DependencyScanStore extends Context.Service<DependencyScanStore, DependencyScanStoreApi>()(
	"@maple/backend/services/dependency-scan/DependencyScanStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "DependencyScanStore", toPersistenceError)
			const random = yield* SecureRandom.SecureRandom
			const newScanId = Effect.map(random.uuidV4(), decodeScanId)

			const startScan: DependencyScanStoreApi["startScan"] = Effect.fn("DependencyScanStore.startScan")(
				function* (input) {
					const now = yield* Clock.currentTimeMillis
					const id = yield* newScanId
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.insertInto(DependencyScans)
								.values({
									id,
									orgId: input.orgId,
									repositoryId: input.repositoryId,
									commitSha: input.commitSha,
									ref: input.ref,
									trigger: input.trigger,
									defaultBranchHead: input.defaultBranchHead,
									status: "running",
									lockfiles: [],
									packageCount: 0,
									vulnerableCount: 0,
									error: null,
									advisoryFingerprint: null,
									startedAt: input.startedAt ?? now,
									finishedAt: null,
								})
								.returning(),
						),
					)
					const row = rows[0]
					if (row === undefined) {
						return yield* new DependencyScanPersistenceError({
							message: "Dependency scan was not created",
						})
					}
					return row
				},
			)

			const completeScan: DependencyScanStoreApi["completeScan"] = Effect.fn(
				"DependencyScanStore.completeScan",
			)(function* (input) {
				const { orgId, scanId } = input
				const now = yield* Clock.currentTimeMillis
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const scan = yield* lockRunningScan(db, orgId, scanId)
							// Scans of one repository settle one at a time, so reconciling sees the last word.
							yield* db.execute(
								Orm.sql`select pg_advisory_xact_lock(hashtext(${scan.repositoryId}), hashtext('dependency_scan'))`,
							)
							const known = yield* db.run(
								PG.from(DependencyFindings)
									.select(
										"lockfilePath",
										"ecosystem",
										"packageName",
										"advisoryId",
										"aliases",
									)
									.where(($) => [$.orgId.eq(orgId), $.repositoryId.eq(scan.repositoryId)]),
							)
							// One row per primary key; a repeated match keeps its last copy.
							const matches = Array.from(
								new Map(
									Arr.map(input.matches, (m) => {
										const kept = keepKnownAdvisoryId(m, known)
										return [matchKey(kept), kept] as const
									}),
								).values(),
							)
							const vulnerableCount = new Set(
								Arr.map(matches, (m) =>
									encodeJsonKey([m.lockfilePath, m.ecosystem, m.packageName, m.version]),
								),
							).size
							// Matches are read from the latest completed scan of a commit only, so a commit
							// rescanned on a schedule keeps one copy of them, not one per scan.
							const atCommit = yield* db.run(
								PG.from(DependencyScans)
									.select("id", "startedAt")
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(scan.repositoryId),
										$.commitSha.eq(scan.commitSha),
										$.status.eq("completed"),
										$.id.neq(scanId),
									]),
							)
							const superseded = Arr.some(
								atCommit,
								(other) =>
									other.startedAt > scan.startedAt ||
									(other.startedAt === scan.startedAt && other.id < scanId),
							)
							if (!superseded) {
								yield* Effect.forEach(Arr.chunksOf(matches, WRITE_CHUNK), (chunk) =>
									db.run(
										PG.insertInto(DependencyScanMatches)
											.values(Arr.map(chunk, (match) => ({ ...match, scanId, orgId })))
											.onConflictDoNothing(),
									),
								)
								yield* Effect.forEach(
									Arr.chunksOf(
										Arr.map(atCommit, (other) => other.id),
										WRITE_CHUNK,
									),
									(chunk) =>
										db.run(
											PG.deleteFrom(DependencyScanMatches).where(($) => [
												$.orgId.eq(orgId),
												$.scanId.in_(...chunk),
											]),
										),
								)
							}
							const newer = scan.defaultBranchHead
								? yield* db.run(
										PG.from(DependencyScans)
											.select("id")
											.where(($) => [
												...newerCompletedScan($, scan),
												$.defaultBranchHead.eq(true),
											])
											.limit(1),
									)
								: []
							if (
								scan.defaultBranchHead &&
								newer.length === 0 &&
								input.incomplete === undefined
							) {
								const groups = yield* Effect.forEach(
									Rec.values(Arr.groupBy(matches, findingKey)),
									(group) =>
										findingId(orgId, scan.repositoryId, group[0]).pipe(
											Effect.map((id) => ({ ...aggregate(group), id })),
										),
								)
								yield* reconcileFindings(db, scan, input.lockfiles, groups, now)
							}
							const rows = yield* db.run(
								PG.update(DependencyScans)
									.set({
										status: "completed",
										lockfiles: input.lockfiles,
										packageCount: input.packageCount,
										vulnerableCount,
										error: input.incomplete ?? null,
										// An incomplete scan never reconciled, so a later scan must not skip on it.
										advisoryFingerprint:
											input.incomplete === undefined
												? (input.advisoryFingerprint ?? null)
												: null,
										finishedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(scanId)])
									.returning(),
							)
							return yield* settledRow(rows, scanId)
						}),
					),
				)
			})

			const failAbandonedScans: DependencyScanStoreApi["failAbandonedScans"] = Effect.fn(
				"DependencyScanStore.failAbandonedScans",
			)(function* (input) {
				const now = yield* Clock.currentTimeMillis
				const failed = yield* dbExecute((db) =>
					db.run(
						PG.update(DependencyScans)
							.set(failedScan(now))
							.where(($) => abandonedScan($, input))
							.returning("id"),
					),
				)
				return failed.length
			})

			const deleteReplacedScans: DependencyScanStoreApi["deleteReplacedScans"] = Effect.fn(
				"DependencyScanStore.deleteReplacedScans",
			)(function* (input) {
				return yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const replaced = yield* db.run(
								PG.from(DependencyScans, "s")
									.select("id")
									.where(($) => [
										$.startedAt.lt(input.startedBefore),
										PG.exists(
											PG.from(DependencyScans, "n")
												.select(() => ({ one: PG.lit(1) }))
												.where((n) => [
													n.repositoryId.eq($.repositoryId),
													n.orgId.eq($.orgId),
													n.defaultBranchHead.eq(true),
													n.status.eq("completed"),
													n.startedAt.gt($.startedAt),
												]),
										),
									])
									.orderBy(($) => [[$.startedAt, "asc"]])
									.limit(input.limit)
									.crossTenant(),
							)
							if (replaced.length === 0) return { scans: 0, matches: 0 }
							const ids = Arr.map(replaced, (row) => row.id)
							const matches = yield* db.run(
								PG.deleteFrom(DependencyScanMatches)
									.where(($) => [PG.inList($.scanId, ids)])
									.crossTenant()
									.returning("scanId"),
							)
							yield* db.run(
								PG.deleteFrom(DependencyScans)
									.where(($) => [PG.inList($.id, ids)])
									.crossTenant(),
							)
							return { scans: ids.length, matches: matches.length }
						}),
					),
				)
			})

			const failScan: DependencyScanStoreApi["failScan"] = Effect.fn("DependencyScanStore.failScan")(
				function* (input) {
					const now = yield* Clock.currentTimeMillis
					return yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunningScan(db, input.orgId, input.scanId)
								const rows = yield* db.run(
									PG.update(DependencyScans)
										.set(failedScan(now, input.error))
										.where(($) => [$.orgId.eq(input.orgId), $.id.eq(input.scanId)])
										.returning(),
								)
								return yield* settledRow(rows, input.scanId)
							}),
						),
					)
				},
			)

			const listFindings: DependencyScanStoreApi["listFindings"] = Effect.fn(
				"DependencyScanStore.listFindings",
			)(function* (input) {
				const repositoryIds = input.repositoryIds
				if (repositoryIds !== undefined && repositoryIds.length === 0) return []
				return yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyFindings)
							.select()
							.where(($) => [
								$.orgId.eq(input.orgId),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(input.repositoryId), (repositoryId) =>
										$.repositoryId.eq(repositoryId),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(repositoryIds), (repositoryIds) =>
										$.repositoryId.in_(...repositoryIds),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(input.status), (status) =>
										$.status.eq(status),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(input.advisoryId), (advisoryId) =>
										hasAdvisory($, advisoryId),
									),
								),
							])
							.orderBy(($) => [
								[PG.caseWhen([[$.status.eq("open"), PG.lit(0)]], PG.lit(1)), "asc"],
								[
									PG.caseWhen(
										[
											[$.severity.eq("critical"), PG.lit(SEVERITY_RANK.critical)],
											[$.severity.eq("high"), PG.lit(SEVERITY_RANK.high)],
											[$.severity.eq("medium"), PG.lit(SEVERITY_RANK.medium)],
											[$.severity.eq("low"), PG.lit(SEVERITY_RANK.low)],
										],
										PG.lit(SEVERITY_RANK.unknown),
									),
									"asc",
								],
								[$.updatedAt, "desc"],
								[$.id, "asc"],
							])
							.limit(input.limit),
					),
				)
			})

			const getFinding: DependencyScanStoreApi["getFinding"] = Effect.fn(
				"DependencyScanStore.getFinding",
			)(function* (input) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyFindings)
							.select()
							.where(($) => [$.orgId.eq(input.orgId), $.id.eq(input.id)])
							.limit(1),
					),
				)
				return Option.fromUndefinedOr(rows[0])
			})

			const setFindingStatus: DependencyScanStoreApi["setFindingStatus"] = Effect.fn(
				"DependencyScanStore.setFindingStatus",
			)(function* (input) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(DependencyFindings)
							.set({
								status: input.status,
								statusReason: input.reason,
								statusChangedBy: input.actor,
								statusChangedAt: now,
								// A person's triage is not the scan that closed it.
								fixedScanId: null,
								fixedSha: null,
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(input.orgId), $.id.eq(input.id)])
							.returning(),
					),
				)
				const row = rows[0]
				if (row === undefined) {
					return yield* new DependencyFindingNotFoundError({
						message: `Dependency finding ${input.id} not found`,
						findingId: input.id,
					})
				}
				return row
			})

			const listScans: DependencyScanStoreApi["listScans"] = Effect.fn("DependencyScanStore.listScans")(
				function* (input) {
					return yield* dbExecute((db) =>
						db.run(
							PG.from(DependencyScans)
								.select()
								.where(($) => [
									$.orgId.eq(input.orgId),
									Option.getOrUndefined(
										Option.map(
											Option.fromUndefinedOr(input.repositoryId),
											(repositoryId) => $.repositoryId.eq(repositoryId),
										),
									),
								])
								.orderBy(($) => [
									[$.startedAt, "desc"],
									[$.id, "asc"],
								])
								.limit(input.limit),
						),
					)
				},
			)

			const latestScan: DependencyScanStoreApi["latestScan"] = Effect.fn(
				"DependencyScanStore.latestScan",
			)(function* (input) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyScans)
							.select()
							.where(($) => [
								$.orgId.eq(input.orgId),
								$.repositoryId.eq(input.repositoryId),
								input.anyStatus === true ? undefined : $.status.eq("completed"),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(input.commitSha), (commitSha) =>
										$.commitSha.eq(commitSha),
									),
								),
								Option.getOrUndefined(
									Option.map(
										Option.fromUndefinedOr(input.defaultBranchHead),
										(defaultBranchHead) => $.defaultBranchHead.eq(defaultBranchHead),
									),
								),
							])
							.orderBy(($) => [
								[$.startedAt, "desc"],
								[$.id, "asc"],
							])
							.limit(1),
					),
				)
				return Option.fromUndefinedOr(rows[0])
			})

			const scanMatches: DependencyScanStoreApi["scanMatches"] = Effect.fn(
				"DependencyScanStore.scanMatches",
			)(function* (input) {
				return yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyScanMatches)
							.select()
							.where(($) => [$.orgId.eq(input.orgId), $.scanId.eq(input.scanId)])
							.orderBy(($) => [
								[$.lockfilePath, "asc"],
								[$.packageName, "asc"],
								[$.version, "asc"],
								[$.advisoryId, "asc"],
							]),
					),
				)
			})

			const latestBranchScans: DependencyScanStoreApi["latestBranchScans"] = Effect.fn(
				"DependencyScanStore.latestBranchScans",
			)(function* (input) {
				return yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyScans)
							.select()
							.distinctOn("repositoryId")
							.where(($) => [$.orgId.eq(input.orgId), $.defaultBranchHead.eq(true)])
							.orderBy(($) => [
								[$.repositoryId, "asc"],
								[$.startedAt, "desc"],
								[$.id, "asc"],
							]),
					),
				)
			})

			const scansAtCommits: DependencyScanStoreApi["scansAtCommits"] = Effect.fn(
				"DependencyScanStore.scansAtCommits",
			)(function* (input) {
				if (input.repositoryIds.length === 0 || input.commitShas.length === 0) return []
				return yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyScans)
							.select()
							.where(($) => [
								$.orgId.eq(input.orgId),
								$.repositoryId.in_(...new Set(input.repositoryIds)),
								$.commitSha.in_(...new Set(input.commitShas)),
							])
							.orderBy(($) => [
								[$.startedAt, "desc"],
								[$.id, "asc"],
							]),
					),
				)
			})

			const matchesOfScans: DependencyScanStoreApi["matchesOfScans"] = Effect.fn(
				"DependencyScanStore.matchesOfScans",
			)(function* (input) {
				if (input.scanIds.length === 0) return []
				return yield* dbExecute((db) =>
					db.run(
						PG.from(DependencyScanMatches)
							.select()
							.where(($) => [$.orgId.eq(input.orgId), $.scanId.in_(...new Set(input.scanIds))]),
					),
				)
			})

			return {
				latestBranchScans,
				scansAtCommits,
				matchesOfScans,
				startScan,
				completeScan,
				failAbandonedScans,
				deleteReplacedScans,
				failScan,
				listFindings,
				getFinding,
				setFindingStatus,
				listScans,
				latestScan,
				scanMatches,
			}
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SecureRandom.layerWebCrypto))
}
