/**
 * Postgres persistence for the repository scanner: scans and the findings they reconcile. Every
 * method takes the org and filters by it.
 */
import {
	RepoScanFindingId,
	RepoScanId,
	type RepoScanFindingKind,
	type RepoScanFindingStatus,
	type RepoScanFindingTriageStatus,
	type RepoScanSecretMode,
	type RepoScanSecretStatus,
	type RepoScanSeverity,
	type RepoScanTrigger,
} from "@maple/domain/repo-scan"
import { GitCommitSha, type VcsRepositoryId } from "@maple/domain/http/vcs"
import type { OrgId, UserId } from "@maple/primitives"
import { RepoScanFindings, RepoScans, type RepoScanFindingRow, type RepoScanRow } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Schema, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import type { MisconfigurationResult, SecretResult } from "@maple/domain/repo-scan-reports"

export class RepoScanPersistenceError extends Schema.TaggedError<RepoScanPersistenceError>()(
	"@maple/repo-scan/RepoScanPersistenceError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export class RepoScanNotFoundError extends Schema.TaggedError<RepoScanNotFoundError>()(
	"@maple/repo-scan/RepoScanNotFoundError",
	{ message: Schema.String, scanId: RepoScanId },
) {}

/** A scan that already completed or failed takes no further writes. */
export class RepoScanNotRunningError extends Schema.TaggedError<RepoScanNotRunningError>()(
	"@maple/repo-scan/RepoScanNotRunningError",
	{ message: Schema.String, scanId: RepoScanId },
) {}

/** The repository already has a scan running; a second one is not started alongside it. */
export class RepoScanAlreadyRunningError extends Schema.TaggedError<RepoScanAlreadyRunningError>()(
	"@maple/repo-scan/RepoScanAlreadyRunningError",
	{ message: Schema.String, repositoryId: Schema.String },
) {}

export class RepoScanFindingNotFoundError extends Schema.TaggedError<RepoScanFindingNotFoundError>()(
	"@maple/repo-scan/RepoScanFindingNotFoundError",
	{ message: Schema.String, findingId: RepoScanFindingId },
) {}

export interface StartRepoScanInput {
	readonly orgId: OrgId
	readonly repositoryId: VcsRepositoryId
	readonly commitSha: GitCommitSha
	readonly ref: string | null
	readonly trigger: RepoScanTrigger
	/** The commit the secret scan reads history from; null reads all of it. */
	readonly secretBaseSha: GitCommitSha | null
}

export interface CompleteRepoScanInput {
	readonly orgId: OrgId
	readonly scanId: RepoScanId
	/** Null when the secret scan was skipped. */
	readonly secretMode: RepoScanSecretMode | null
	readonly secretStatus: RepoScanSecretStatus
	readonly secrets: ReadonlyArray<SecretResult>
	readonly misconfigurations: ReadonlyArray<MisconfigurationResult>
	/** False when the misconfiguration list was cut: then nothing is marked fixed. */
	readonly misconfigurationsComplete: boolean
	/** Files Trivy could not parse: their open findings are not marked fixed. */
	readonly unparsedFiles?: ReadonlyArray<string> | undefined
	/** Why the results are not the whole answer; kept on the scan row. */
	readonly note?: string | undefined
}

export interface SetRepoScanFindingStatusInput {
	readonly orgId: OrgId
	readonly id: RepoScanFindingId
	readonly status: RepoScanFindingTriageStatus
	readonly reason: string | null
	readonly actor: UserId
}

export interface RepoScanOpenCount {
	readonly repositoryId: VcsRepositoryId
	readonly kind: RepoScanFindingKind
	readonly count: number
}

const ABANDONED_SCAN_ERROR = "The scan stopped before it finished"

export interface RepoScanStoreApi {
	/** Fails with `RepoScanAlreadyRunningError` while another scan of the repository runs. */
	readonly startScan: (
		input: StartRepoScanInput,
	) => Effect.Effect<RepoScanRow, RepoScanPersistenceError | RepoScanAlreadyRunningError>
	/** Stores the results and settles the scan in one transaction. */
	readonly completeScan: (
		input: CompleteRepoScanInput,
	) => Effect.Effect<
		RepoScanRow,
		RepoScanPersistenceError | RepoScanNotFoundError | RepoScanNotRunningError
	>
	readonly failScan: (input: {
		readonly orgId: OrgId
		readonly scanId: RepoScanId
		readonly error: string
	}) => Effect.Effect<
		RepoScanRow,
		RepoScanPersistenceError | RepoScanNotFoundError | RepoScanNotRunningError
	>
	/** Settles a repository's scans still `running` past `startedBefore` as failed. Returns how many. */
	readonly failAbandonedScans: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly startedBefore: number
	}) => Effect.Effect<number, RepoScanPersistenceError>
	/**
	 * The repository's newest scan: completed only, or any status. `secretStatuses` keeps only
	 * completed scans whose secret scan ended in one of them.
	 */
	readonly latestScan: (input: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly anyStatus?: boolean
		readonly secretStatuses?: ReadonlyArray<RepoScanSecretStatus>
	}) => Effect.Effect<Option.Option<RepoScanRow>, RepoScanPersistenceError>
	/** Each repository's newest scan, any status. */
	readonly latestScans: (input: {
		readonly orgId: OrgId
	}) => Effect.Effect<ReadonlyArray<RepoScanRow>, RepoScanPersistenceError>
	readonly openCounts: (input: {
		readonly orgId: OrgId
	}) => Effect.Effect<ReadonlyArray<RepoScanOpenCount>, RepoScanPersistenceError>
	/** Most severe first, then most recently updated. */
	readonly listFindings: (input: {
		readonly orgId: OrgId
		readonly kind?: RepoScanFindingKind | undefined
		readonly repositoryId?: VcsRepositoryId | undefined
		/** Only these repositories; an empty list reads nothing. */
		readonly repositoryIds?: ReadonlyArray<VcsRepositoryId> | undefined
		readonly status?: RepoScanFindingStatus | undefined
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<RepoScanFindingRow>, RepoScanPersistenceError>
	readonly getFinding: (input: {
		readonly orgId: OrgId
		readonly id: RepoScanFindingId
	}) => Effect.Effect<Option.Option<RepoScanFindingRow>, RepoScanPersistenceError>
	readonly setFindingStatus: (
		input: SetRepoScanFindingStatusInput,
	) => Effect.Effect<RepoScanFindingRow, RepoScanPersistenceError | RepoScanFindingNotFoundError>
}

const toPersistenceError = makePersistenceErrorMapper(
	RepoScanPersistenceError,
	"Repository scan store operation failed",
)

const decodeScanId = Schema.decodeSync(RepoScanId)
const decodeFindingId = Schema.decodeSync(RepoScanFindingId)
const decodeSha = Schema.decodeOption(GitCommitSha)
const encodeJsonKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Rows per statement: ~30 binds each keeps one insert far under Postgres's 65,535. */
const WRITE_CHUNK = 500

export const SEVERITY_RANK = {
	critical: 0,
	high: 1,
	medium: 2,
	low: 3,
	unknown: 4,
} satisfies Record<RepoScanSeverity, number>

const sha256Hex = (text: string) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
		Effect.map((digest) =>
			Arr.join(
				Array.from(new Uint8Array(digest), (byte) => Str.padStart(2, "0")(byte.toString(16))),
				"",
			),
		),
	)

/**
 * A secret is keyed by gitleaks' fingerprint (commit, file, rule, line): it lives in that commit
 * for good. A misconfiguration by check, file and resource, not line, so an edit above it keeps it.
 * Without a resource (Dockerfiles, many manifests) the start line tells one failure from another.
 */
export const secretKey = (secret: SecretResult) => encodeJsonKey(["secret", secret.fingerprint])
export const misconfigurationKey = (result: MisconfigurationResult) =>
	encodeJsonKey(
		result.resource === null
			? ["misconfiguration", result.ruleId, result.filePath, "", result.startLine ?? 0]
			: ["misconfiguration", result.ruleId, result.filePath, result.resource],
	)

const findingIdOf = (orgId: OrgId, repositoryId: VcsRepositoryId, key: string) =>
	sha256Hex(encodeJsonKey([orgId, repositoryId, key])).pipe(
		Effect.map((hex) => decodeFindingId(Str.slice(0, 32)(hex))),
	)

type FindingInsert = PG.InsertRowOf<typeof RepoScanFindings>

const lockRunningScan = (db: MapleDb, orgId: OrgId, scanId: RepoScanId) =>
	Effect.gen(function* () {
		const rows = yield* db.run(
			PG.from(RepoScans)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(scanId)])
				.limit(1)
				.forUpdate(),
		)
		const row = rows[0]
		if (row === undefined)
			return yield* new RepoScanNotFoundError({
				message: `Repository scan ${scanId} not found`,
				scanId,
			})
		if (row.status !== "running")
			return yield* new RepoScanNotRunningError({
				message: `Repository scan ${scanId} already ${row.status}`,
				scanId,
			})
		return row
	})

const settledRow = (rows: ReadonlyArray<RepoScanRow>, scanId: RepoScanId) =>
	rows[0] === undefined
		? Effect.fail(new RepoScanPersistenceError({ message: `Repository scan ${scanId} was not updated` }))
		: Effect.succeed(rows[0])

/**
 * Inserts or refreshes findings. A `fixed` one that is reported again reopens; a dismissed or
 * accepted one keeps its triage.
 */
const upsertFindings = (db: MapleDb, orgId: OrgId, rows: ReadonlyArray<FindingInsert>) =>
	Effect.forEach(
		Arr.chunksOf(rows, WRITE_CHUNK),
		(chunk) =>
			db.run(
				PG.insertInto(RepoScanFindings)
					.values(chunk)
					.onConflictDoUpdate({
						target: ["id"],
						set: ($, excluded) => ({
							title: excluded.title,
							description: excluded.description,
							severity: excluded.severity,
							startLine: excluded.startLine,
							endLine: excluded.endLine,
							resolution: excluded.resolution,
							primaryUrl: excluded.primaryUrl,
							lastSeenScanId: excluded.lastSeenScanId,
							lastSeenSha: excluded.lastSeenSha,
							updatedAt: excluded.updatedAt,
							status: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(RepoScanFindings.columns.status, "open"),
									],
								],
								$.status,
							),
							fixedScanId: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(RepoScanFindings.columns.fixedScanId, null),
									],
								],
								$.fixedScanId,
							),
							fixedSha: PG.caseWhen(
								[
									[
										$.status.eq("fixed"),
										PG.typedValue(RepoScanFindings.columns.fixedSha, null),
									],
								],
								$.fixedSha,
							),
						}),
						where: ($) => $.orgId.eq(orgId),
					}),
			),
		{ discard: true },
	)

export class RepoScanStore extends Context.Service<RepoScanStore, RepoScanStoreApi>()(
	"@maple/backend/services/repo-scan/RepoScanStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "RepoScanStore", toPersistenceError)
			const random = yield* SecureRandom.SecureRandom
			const newScanId = Effect.map(random.uuidV4(), decodeScanId)

			const startScan: RepoScanStoreApi["startScan"] = Effect.fn("RepoScanStore.startScan")(
				function* (input) {
					const now = yield* Clock.currentTimeMillis
					const id = yield* newScanId
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.insertInto(RepoScans)
								.values({
									id,
									orgId: input.orgId,
									repositoryId: input.repositoryId,
									commitSha: input.commitSha,
									ref: input.ref,
									trigger: input.trigger,
									status: "running",
									secretBaseSha: input.secretBaseSha,
									secretMode: null,
									secretCount: 0,
									misconfigurationCount: 0,
									error: null,
									startedAt: now,
									finishedAt: null,
									secretStatus: null,
								})
								// The partial unique index on running scans: a second start is no row.
								.onConflictDoNothing()
								.returning(),
						),
					)
					const row = rows[0]
					if (row === undefined)
						return yield* new RepoScanAlreadyRunningError({
							message: "A scan of this repository is already running",
							repositoryId: input.repositoryId,
						})
					return row
				},
			)

			const completeScan: RepoScanStoreApi["completeScan"] = Effect.fn("RepoScanStore.completeScan")(
				function* (input) {
					const { orgId, scanId } = input
					const now = yield* Clock.currentTimeMillis
					return yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const scan = yield* lockRunningScan(db, orgId, scanId)
								// Scans of one repository settle one at a time, so reconciling sees the last word.
								yield* db.execute(
									Orm.sql`select pg_advisory_xact_lock(hashtext(${scan.repositoryId}), hashtext('repo_scan'))`,
								)
								const base = {
									orgId,
									repositoryId: scan.repositoryId,
									status: "open" as const,
									firstSeenScanId: scan.id,
									lastSeenScanId: scan.id,
									firstSeenSha: scan.commitSha,
									lastSeenSha: scan.commitSha,
									fixedScanId: null,
									fixedSha: null,
									statusReason: null,
									statusChangedBy: null,
									statusChangedAt: null,
									createdAt: now,
									updatedAt: now,
								}
								const secretRows = yield* Effect.forEach(input.secrets, (secret) =>
									findingIdOf(orgId, scan.repositoryId, secretKey(secret)).pipe(
										Effect.map((id): FindingInsert => ({
											...base,
											id,
											kind: "secret",
											ruleId: secret.ruleId,
											title: secret.ruleId,
											description: secret.description,
											severity: secret.severity,
											filePath: secret.filePath,
											startLine: secret.startLine,
											endLine: secret.endLine,
											commitSha: Option.getOrNull(decodeSha(secret.commitSha ?? "")),
											authoredAt: secret.authoredAt,
											fingerprint: secret.fingerprint,
											resolution: null,
											resourceType: null,
											resource: null,
											primaryUrl: null,
										})),
									),
								)
								const misconfigRows = yield* Effect.forEach(
									input.misconfigurations,
									(result) =>
										findingIdOf(
											orgId,
											scan.repositoryId,
											misconfigurationKey(result),
										).pipe(
											Effect.map((id): FindingInsert => ({
												...base,
												id,
												kind: "misconfiguration",
												ruleId: result.ruleId,
												title: result.title,
												description: result.description,
												severity: result.severity,
												filePath: result.filePath,
												startLine: result.startLine,
												endLine: result.endLine,
												commitSha: null,
												authoredAt: null,
												fingerprint: null,
												resolution: result.resolution,
												resourceType: result.resourceType,
												resource: result.resource,
												primaryUrl: result.primaryUrl,
											})),
										),
								)
								// One row per id; a repeated result keeps its last copy.
								const unique = Array.from(
									new Map(
										Arr.map([...secretRows, ...misconfigRows], (row) => [row.id, row]),
									).values(),
								)
								yield* upsertFindings(db, orgId, unique)
								// A slower scan of an older head must not undo what a newer one settled.
								const newer = yield* db.run(
									PG.from(RepoScans)
										.select("id")
										.where(($) => [
											$.orgId.eq(orgId),
											$.repositoryId.eq(scan.repositoryId),
											$.status.eq("completed"),
											$.startedAt.gt(scan.startedAt),
										])
										.limit(1),
								)
								// Each scan reads the whole tree for misconfigurations, so one it no longer
								// reports is fixed. Secrets stay in history: only triage closes them.
								if (input.misconfigurationsComplete && newer.length === 0) {
									const seen = new Set(Arr.map(misconfigRows, (row) => row.id))
									// A file Trivy could not parse was not checked: what it held is unknown, not fixed.
									const unparsed = new Set(input.unparsedFiles ?? [])
									const open = yield* db.run(
										PG.from(RepoScanFindings)
											.select("id", "filePath")
											.where(($) => [
												$.orgId.eq(orgId),
												$.repositoryId.eq(scan.repositoryId),
												$.kind.eq("misconfiguration"),
												$.status.eq("open"),
											]),
									)
									const fixedIds = Arr.map(
										Arr.filter(
											open,
											(row) => !seen.has(row.id) && !unparsed.has(row.filePath),
										),
										(row) => row.id,
									)
									yield* Effect.forEach(
										Arr.chunksOf(fixedIds, WRITE_CHUNK),
										(chunk) =>
											db.run(
												PG.update(RepoScanFindings)
													.set({
														status: "fixed",
														fixedScanId: scan.id,
														fixedSha: scan.commitSha,
														updatedAt: now,
													})
													.where(($) => [
														$.orgId.eq(orgId),
														$.status.eq("open"),
														$.id.in_(...chunk),
													]),
											),
										{ discard: true },
									)
								}
								const rows = yield* db.run(
									PG.update(RepoScans)
										.set({
											status: "completed",
											secretMode: input.secretMode,
											secretStatus: input.secretStatus,
											secretCount: secretRows.length,
											misconfigurationCount: misconfigRows.length,
											error: input.note ?? null,
											finishedAt: now,
										})
										.where(($) => [$.orgId.eq(orgId), $.id.eq(scanId)])
										.returning(),
								)
								return yield* settledRow(rows, scanId)
							}),
						),
					)
				},
			)

			const failScan: RepoScanStoreApi["failScan"] = Effect.fn("RepoScanStore.failScan")(
				function* (input) {
					const now = yield* Clock.currentTimeMillis
					return yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunningScan(db, input.orgId, input.scanId)
								const rows = yield* db.run(
									PG.update(RepoScans)
										.set({ status: "failed", error: input.error, finishedAt: now })
										.where(($) => [$.orgId.eq(input.orgId), $.id.eq(input.scanId)])
										.returning(),
								)
								return yield* settledRow(rows, input.scanId)
							}),
						),
					)
				},
			)

			const failAbandonedScans: RepoScanStoreApi["failAbandonedScans"] = Effect.fn(
				"RepoScanStore.failAbandonedScans",
			)(function* (input) {
				const now = yield* Clock.currentTimeMillis
				const failed = yield* dbExecute((db) =>
					db.run(
						PG.update(RepoScans)
							.set({ status: "failed", error: ABANDONED_SCAN_ERROR, finishedAt: now })
							.where(($) => [
								$.orgId.eq(input.orgId),
								$.repositoryId.eq(input.repositoryId),
								$.status.eq("running"),
								$.startedAt.lt(input.startedBefore),
							])
							.returning("id"),
					),
				)
				return failed.length
			})

			const latestScan: RepoScanStoreApi["latestScan"] = Effect.fn("RepoScanStore.latestScan")(
				function* (input) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(RepoScans)
								.select()
								.where(($) => [
									$.orgId.eq(input.orgId),
									$.repositoryId.eq(input.repositoryId),
									input.anyStatus === true ? undefined : $.status.eq("completed"),
									input.secretStatuses === undefined
										? undefined
										: $.secretStatus.in_(...input.secretStatuses),
								])
								.orderBy(($) => [
									[$.startedAt, "desc"],
									[$.id, "asc"],
								])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0])
				},
			)

			const latestScans: RepoScanStoreApi["latestScans"] = Effect.fn("RepoScanStore.latestScans")(
				function* (input) {
					return yield* dbExecute((db) =>
						db.run(
							PG.from(RepoScans)
								.select()
								.distinctOn("repositoryId")
								.where(($) => [$.orgId.eq(input.orgId)])
								.orderBy(($) => [
									[$.repositoryId, "asc"],
									[$.startedAt, "desc"],
									[$.id, "asc"],
								]),
						),
					)
				},
			)

			const openCounts: RepoScanStoreApi["openCounts"] = Effect.fn("RepoScanStore.openCounts")(
				function* (input) {
					const groups = yield* dbExecute((db) =>
						db.run(
							PG.from(RepoScanFindings)
								.select(($) => ({
									repositoryId: $.repositoryId,
									kind: $.kind,
									count: PG.count(),
								}))
								.where(($) => [$.orgId.eq(input.orgId), $.status.eq("open")])
								.groupBy("repositoryId", "kind"),
						),
					)
					return Arr.map(groups, (group): RepoScanOpenCount => ({
						repositoryId: group.repositoryId,
						kind: group.kind,
						count: Number(group.count),
					}))
				},
			)

			const listFindings: RepoScanStoreApi["listFindings"] = Effect.fn("RepoScanStore.listFindings")(
				function* (input) {
					const repositoryIds = input.repositoryIds
					if (repositoryIds !== undefined && repositoryIds.length === 0) return []
					return yield* dbExecute((db) =>
						db.run(
							PG.from(RepoScanFindings)
								.select()
								.where(($) => [
									$.orgId.eq(input.orgId),
									input.kind === undefined ? undefined : $.kind.eq(input.kind),
									input.repositoryId === undefined
										? undefined
										: $.repositoryId.eq(input.repositoryId),
									repositoryIds === undefined
										? undefined
										: $.repositoryId.in_(...repositoryIds),
									input.status === undefined ? undefined : $.status.eq(input.status),
								])
								.orderBy(($) => [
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
				},
			)

			const getFinding: RepoScanStoreApi["getFinding"] = Effect.fn("RepoScanStore.getFinding")(
				function* (input) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(RepoScanFindings)
								.select()
								.where(($) => [$.orgId.eq(input.orgId), $.id.eq(input.id)])
								.limit(1),
						),
					)
					return Option.fromUndefinedOr(rows[0])
				},
			)

			const setFindingStatus: RepoScanStoreApi["setFindingStatus"] = Effect.fn(
				"RepoScanStore.setFindingStatus",
			)(function* (input) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.update(RepoScanFindings)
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
				if (row === undefined)
					return yield* new RepoScanFindingNotFoundError({
						message: `Repository scan finding ${input.id} not found`,
						findingId: input.id,
					})
				return row
			})

			return {
				startScan,
				completeScan,
				failScan,
				failAbandonedScans,
				latestScan,
				latestScans,
				openCounts,
				listFindings,
				getFinding,
				setFindingStatus,
			} satisfies RepoScanStoreApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SecureRandom.layerWebCrypto))
}
