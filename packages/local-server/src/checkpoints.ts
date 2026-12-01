// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, rm, rmdir, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
	DateTime,
	Duration,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { HttpClient, HttpClientRequest } from "effect/http"
import { CHDB_VERSION, MAPLE_VERSION } from "./version"
import { serverUrl } from "./local-address"
import { errnoCode, syscallError, type StoreSyscallError } from "./store-errors"
import { isProcessAlive } from "./process-liveness"
import { MAINTENANCE_TOKEN_HEADER, readMaintenanceToken } from "./maintenance-auth"
import { Chdb, MERGE_TREE_CONFIG_XML, RAW_TELEMETRY_TTL_COLUMNS, writeIngestConfig } from "./chdb"
import { ttlDaysFromDefinition } from "./schema-manifest"
import { sha256File } from "./checkpoint-digest"
import {
	type DurabilityFaults,
	durableJsonPromise as durableJson,
	durableRemovePromise as durableRemove,
	durableRenamePromise as durableRename,
	ensurePrivateDirectoryPromise as ensurePrivateDirectory,
	syncDirectoryPromise as syncDirectory,
	syncTreePromise as syncTree,
} from "./durable-files"
import {
	eventingControlSnapshotPath,
	openControlStore,
	restoreControlSnapshot,
	validateControlSnapshot,
	type EventingControlSnapshotValidation,
} from "./eventing/control-store"
import { CURRENT_LOCAL_SCHEMA, SCHEMA_FINGERPRINT } from "./schema-identity"
import schemaSql from "./schema/local-schema.sql" with { type: "text" }
import {
	dataDirSidecarPath,
	markStoreClosedDurablePromise as markStoreClosedDurable,
	storeMarkerPath,
	storeOpenMarkerPath,
	writeStoreMarkerDurablePromise as writeStoreMarkerDurable,
} from "./store-version"
import { decodeJsonEffect, decodeJsonSync, encodeJson } from "./json"

const STATE_FORMAT_VERSION = 1
const MANIFEST_FORMAT_VERSION = 2
const OPERATION_FORMAT_VERSION = 1
const RESTORE_TRANSACTION_FORMAT_VERSION = 1
const RESET_TRANSACTION_FORMAT_VERSION = 1
const CHECKPOINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RESETTABLE_LIVE_ENTRIES = new Set(["control", "data", "metadata", "status", "store", "tmp"])
export const CHECKPOINT_REOPEN_PROBE_ENV = "MAPLE_INTERNAL_CHECKPOINT_REOPEN_DATA_DIR"

const CheckpointUuid = Schema.String.check(Schema.isPattern(CHECKPOINT_ID))

// Plain-string validation helpers used by the archive seams (pins, maintenance
// lock, deterministic scratch dirs), which deal in journal-recorded string ids
// rather than the branded checkpoint schema types above.
const validateId = (value: string, kind: string): string => {
	if (!CHECKPOINT_ID.test(value)) throw new Error(`invalid ${kind} ID: ${value}`)
	return Str.toLowerCase(value)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const requiredString = (record: Record<string, unknown>, key: string): string => {
	const value = record[key]
	if (typeof value !== "string" || value.length === 0) throw new Error(`invalid ${key}`)
	return value
}

export const CheckpointId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointId"))
export type CheckpointId = typeof CheckpointId.Type

export const CheckpointOperationId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointOperationId"))
export type CheckpointOperationId = typeof CheckpointOperationId.Type

export const CheckpointQuarantineId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointQuarantineId"))
export type CheckpointQuarantineId = typeof CheckpointQuarantineId.Type

const IsoDateTime = Schema.String.check(
	Schema.makeFilter((value: string) => Number.isFinite(Date.parse(value)), {
		description: "Expected an ISO date-time string",
	}),
)
const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
/** Rows per UTC day for each raw table, with the table's TTL in days, measured on `countedOn`. */
const RetainedDaysSchema = Schema.Struct({
	countedOn: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
	tables: Schema.Record(
		Schema.String,
		Schema.Struct({
			ttlDays: Schema.NullOr(NonNegativeInt),
			days: Schema.Record(Schema.String, NonNegativeInt),
		}),
	),
})

export type RetainedDays = typeof RetainedDaysSchema.Type

const CheckpointValidationSchema = Schema.Struct({
	validatedAt: IsoDateTime,
	traces: NonNegativeInt,
	logs: NonNegativeInt,
	metricsSum: NonNegativeInt,
	metricsGauge: NonNegativeInt,
	metricsHistogram: NonNegativeInt,
	metricsExponentialHistogram: NonNegativeInt,
	materializedViews: NonNegativeInt,
	/** Absent in manifests from older binaries, which compare the totals above. */
	retained: Schema.optionalKey(RetainedDaysSchema),
})

export type CheckpointValidation = typeof CheckpointValidationSchema.Type

const CheckpointManifestFields = {
	checkpointId: CheckpointId,
	operationId: CheckpointOperationId,
	mapleVersion: Schema.String,
	chdbVersion: Schema.String,
	schemaFingerprint: Schema.String,
	createdAt: IsoDateTime,
	sourceDataDir: Schema.String,
	backupRelativePath: Schema.String,
	backupBytes: NonNegativeInt,
	validation: CheckpointValidationSchema,
} as const

const EventingControlSnapshotValidationSchema = Schema.Struct({
	schemaVersion: NonNegativeInt,
	projectionRevisions: NonNegativeInt,
	projectionFailures: NonNegativeInt,
	stagedEvents: NonNegativeInt,
	readyEvents: NonNegativeInt,
})

const CheckpointManifestSchema = Schema.Union([
	Schema.Struct({ formatVersion: Schema.Literal(1), ...CheckpointManifestFields }),
	Schema.Struct({
		formatVersion: Schema.Literal(MANIFEST_FORMAT_VERSION),
		...CheckpointManifestFields,
		controlRelativePath: Schema.String,
		controlBytes: NonNegativeInt,
		controlSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
		controlValidation: EventingControlSnapshotValidationSchema,
	}),
])

export type CheckpointManifest = typeof CheckpointManifestSchema.Type

const CheckpointStateSchema = Schema.Struct({
	formatVersion: Schema.Literal(STATE_FORMAT_VERSION),
	revision: CheckpointOperationId,
	current: CheckpointId,
	previous: Schema.NullOr(CheckpointId),
	committedAt: IsoDateTime,
})

export type CheckpointState = typeof CheckpointStateSchema.Type

const CheckpointOperationPhase = Schema.Literals([
	"intent",
	"backup-complete",
	"manifest-complete",
	"pointer-complete",
	"retention-complete",
])
const RestoreTransactionPhase = Schema.Literals([
	"intent",
	"restore-ready",
	"old-quarantined",
	"new-live",
	"markers-committed",
])
const ResetTransactionPhase = Schema.Literals(["intent", "live-cleared", "markers-cleared"])
const ResetTarget = Schema.Literals(["control", "data", "metadata", "status", "store", "tmp"])

const CheckpointOperationSchema = Schema.Struct({
	formatVersion: Schema.Literal(OPERATION_FORMAT_VERSION),
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
	baseRevision: Schema.NullOr(CheckpointOperationId),
	baseCurrent: Schema.NullOr(CheckpointId),
	basePrevious: Schema.NullOr(CheckpointId),
	phase: CheckpointOperationPhase,
	startedAt: IsoDateTime,
})

type CheckpointOperation = typeof CheckpointOperationSchema.Type

const MaintenanceOwnerSchema = Schema.Struct({
	formatVersion: Schema.Literal(1),
	operationId: CheckpointOperationId,
	pid: NonNegativeInt,
	startedAt: IsoDateTime,
	// Distinguishes this process from an earlier one that got the same PID
	// (containers restart with deterministic PIDs).
	instanceId: Schema.optionalKey(Schema.String),
})

type MaintenanceOwner = typeof MaintenanceOwnerSchema.Type

const RestoreTransactionSchema = Schema.Struct({
	formatVersion: Schema.Literal(RESTORE_TRANSACTION_FORMAT_VERSION),
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
	quarantineId: CheckpointQuarantineId,
	phase: RestoreTransactionPhase,
	createdAt: IsoDateTime,
	validation: Schema.NullOr(CheckpointValidationSchema),
	// Absent on transactions an older build wrote, which copied the registry.
	registry: Schema.optionalKey(Schema.Literal("moved")),
})

type RestoreTransaction = typeof RestoreTransactionSchema.Type

const ResetTransactionSchema = Schema.Struct({
	formatVersion: Schema.Literal(RESET_TRANSACTION_FORMAT_VERSION),
	operationId: CheckpointOperationId,
	dataDir: Schema.String,
	targets: Schema.Array(ResetTarget),
	phase: ResetTransactionPhase,
	createdAt: IsoDateTime,
})

type ResetTransaction = typeof ResetTransactionSchema.Type

const RetirementRecordSchema = Schema.Struct({
	formatVersion: Schema.Literal(1),
	retirementId: CheckpointOperationId,
	checkpointId: CheckpointId,
	stateRevision: CheckpointOperationId,
})

const RestoreReadySchema = Schema.Struct({
	formatVersion: Schema.Literal(1),
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
})

const checkpointErrorFields = {
	dataDir: Schema.String,
	operationId: CheckpointOperationId,
	message: Schema.String,
	cause: Schema.String,
}

/** Where creation failed. The CLI scrubs error messages from telemetry, so the span carries this instead. */
export const CheckpointCreateStage = Schema.Literals([
	"lock",
	"prepare",
	"backup",
	"sync",
	"control",
	"commit",
])
export type CheckpointCreateStage = typeof CheckpointCreateStage.Type

export class CheckpointCreateError extends Schema.TaggedError<CheckpointCreateError>()(
	"@maple/cli/CheckpointCreateError",
	{
		...checkpointErrorFields,
		checkpointId: CheckpointId,
		stage: Schema.optionalKey(CheckpointCreateStage),
	},
) {}

/** Kept verbatim — it is the whole remedy the user gets. */
const MISSING_BACKUPS_CONFIG_MESSAGE =
	"the running server's chDB config has no `<backups>` stanza, so it " +
	"cannot take checkpoints. Restart `maple start` without " +
	"`--chdb-config-file` to use the generated default, or add " +
	"`<backups><allowed_disk>default</allowed_disk>" +
	"<allowed_path>backups</allowed_path></backups>` to your config."

/**
 * A checkpoint the CLI correctly refuses to take: the running server's chDB
 * config carries no `<backups>` stanza, or another live maintenance operation
 * holds the store. An unmet precondition, not a failure, so `expected` lets
 * `bin.ts` exit 1 with the root span `Ok` (`recoverExpected`).
 */
export class CheckpointPreconditionError extends Schema.TaggedError<CheckpointPreconditionError>()(
	"@maple/cli/CheckpointPreconditionError",
	{ dataDir: Schema.String, message: Schema.String },
) {
	readonly expected = true
}

/** A live process holds the store's maintenance lock: a concurrent checkpoint, restore or archive. */
export class MaintenanceLockBusyError extends Schema.TaggedError<MaintenanceLockBusyError>()(
	"@maple/cli/MaintenanceLockBusyError",
	{ lockPath: Schema.String, pid: Schema.Number, message: Schema.String },
) {}

const isMaintenanceLockBusy = Schema.is(MaintenanceLockBusyError)

export class CheckpointRecoveryError extends Schema.TaggedError<CheckpointRecoveryError>()(
	"@maple/cli/CheckpointRecoveryError",
	checkpointErrorFields,
) {}

export class CheckpointResetError extends Schema.TaggedError<CheckpointResetError>()(
	"@maple/cli/CheckpointResetError",
	checkpointErrorFields,
) {}

export class CheckpointRestoreError extends Schema.TaggedError<CheckpointRestoreError>()(
	"@maple/cli/CheckpointRestoreError",
	{ ...checkpointErrorFields, selector: Schema.String },
) {}

/** A registry or transaction invariant this build refuses to guess past. */
export class CheckpointStateError extends Schema.TaggedError<CheckpointStateError>()(
	"@maple/cli/CheckpointStateError",
	{ message: Schema.String },
) {}

export class CheckpointRetainedError extends Schema.TaggedError<CheckpointRetainedError>()(
	"@maple/cli/CheckpointRetainedError",
	{ dataDir: Schema.String, message: Schema.String, cause: Schema.optionalKey(Schema.String) },
) {}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A best-effort checkpoint file operation that failed; callers ignore or remap it. */
export class CheckpointFileError extends Schema.TaggedError<CheckpointFileError>()(
	"@maple/cli/CheckpointFileError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const checkpointFileError = (cause: unknown): CheckpointFileError =>
	new CheckpointFileError({ message: errorMessage(cause), cause })

const errorCause = (error: unknown): string =>
	error instanceof Error ? (error.stack ?? error.message) : String(error)

export interface CheckpointOptions {
	readonly dataDir: string
	readonly host: string
	readonly port: number
	readonly faults?: DurabilityFaults
}

export interface ResolvedCheckpoint {
	readonly checkpointId: CheckpointId
	/** The data dir whose registry holds the snapshot now, which is not
	 * necessarily `manifest.sourceDataDir` once the store has been moved. */
	readonly dataDir: string
	readonly snapshotDir: string
	readonly backupDir: string
	readonly backupSqlPath: string
	readonly manifest: CheckpointManifest
}

export interface RestoreRecoveryFaults {
	readonly afterLiveQuarantineRename?: () => void | Promise<void>
	readonly afterOldQuarantinedRecord?: () => void | Promise<void>
	readonly afterRestoredLiveRename?: () => void | Promise<void>
	readonly afterNewLiveRecord?: () => void | Promise<void>
	readonly afterStoreMarkerWrite?: () => void | Promise<void>
	readonly afterOpenMarkerRemoval?: () => void | Promise<void>
	readonly afterMarkersCommittedRecord?: () => void | Promise<void>
	readonly afterReadyMarkerRemoval?: () => void | Promise<void>
	readonly afterRestoreRootRemoval?: () => void | Promise<void>
	readonly afterResetIntent?: () => void | Promise<void>
	readonly afterResetEntryRemoval?: (entry: string) => void | Promise<void>
	readonly afterResetLiveClearedRecord?: () => void | Promise<void>
	readonly afterResetStoreMarkerRemoval?: () => void | Promise<void>
	readonly afterResetOpenMarkerRemoval?: () => void | Promise<void>
	readonly afterResetMarkersClearedRecord?: () => void | Promise<void>
	readonly afterResetTransactionRemoval?: () => void | Promise<void>
}

export const checkpointRoot = (dataDir: string): string => join(resolve(dataDir), "backups")
export const checkpointStatePath = (dataDir: string): string => join(checkpointRoot(dataDir), "state.json")
export const checkpointSnapshotsRoot = (dataDir: string): string => join(checkpointRoot(dataDir), "snapshots")
export const checkpointOperationsRoot = (dataDir: string): string =>
	join(checkpointRoot(dataDir), "operations")
export const checkpointPinsRoot = (dataDir: string): string => join(checkpointRoot(dataDir), "pins")
export const checkpointQuarantineRoot = (dataDir: string): string =>
	join(checkpointRoot(dataDir), "quarantine")
export const checkpointRetiringRoot = (dataDir: string): string => join(checkpointRoot(dataDir), "retiring")

const decodeCheckpointId = Schema.decodeUnknownSync(CheckpointId)
const decodeCheckpointOperationId = Schema.decodeUnknownSync(CheckpointOperationId)
const decodeCheckpointQuarantineId = Schema.decodeUnknownSync(CheckpointQuarantineId)

const validateCheckpointId = (value: unknown, kind = "checkpoint"): CheckpointId => {
	try {
		return decodeCheckpointId(value)
	} catch {
		throw new Error(`invalid ${kind} ID: ${String(value)}`)
	}
}

const validateOperationId = (value: unknown, kind = "operation"): CheckpointOperationId => {
	try {
		return decodeCheckpointOperationId(value)
	} catch {
		throw new Error(`invalid ${kind} ID: ${String(value)}`)
	}
}

const validateQuarantineId = (value: unknown): CheckpointQuarantineId => {
	try {
		return decodeCheckpointQuarantineId(value)
	} catch {
		throw new Error(`invalid quarantine ID: ${String(value)}`)
	}
}

export const checkpointSnapshotDir = (dataDir: string, checkpointId: CheckpointId): string =>
	join(checkpointSnapshotsRoot(dataDir), checkpointId)

const maintenanceLockPath = (dataDir: string): string => `${resolve(dataDir)}.maple-maintenance-lock`
export const restoreTransactionPath = (dataDir: string): string =>
	`${resolve(dataDir)}.restore-transaction.json`
export const resetTransactionPath = (dataDir: string): string => `${resolve(dataDir)}.reset-transaction.json`
export const restoreRootPath = (dataDir: string, operationId: CheckpointOperationId): string =>
	`${resolve(dataDir)}.restore-${operationId}`
export const restoreDataPath = (dataDir: string, operationId: CheckpointOperationId): string =>
	join(restoreRootPath(dataDir, operationId), "data")
export const restoreQuarantinePath = (
	dataDir: string,
	operationId: CheckpointOperationId,
	quarantineId: CheckpointQuarantineId,
): string => `${resolve(dataDir)}.quarantine-${operationId}-${quarantineId}`
/** Validation restores go beside the data dir (same volume), never to tmpfs. */
export const checkpointValidationScratchRoot = (dataDir: string): string =>
	`${resolve(dataDir)}.checkpoint-scratch`
/** Consecutive refresh failures, outside the registry so a failing first
 * checkpoint never makes an empty registry look populated. */
export const checkpointFailuresPath = (dataDir: string): string =>
	`${resolve(dataDir)}.checkpoint-failures.json`
const operationDir = (dataDir: string, operationId: CheckpointOperationId): string =>
	join(checkpointOperationsRoot(dataDir), `checkpoint-${operationId}`)
const operationPath = (dataDir: string, operationId: CheckpointOperationId): string =>
	join(operationDir(dataDir, operationId), "intent.json")
const snapshotManifestPath = (dataDir: string, checkpointId: CheckpointId): string =>
	join(checkpointSnapshotDir(dataDir, checkpointId), "manifest.json")
const snapshotBackupDir = (dataDir: string, checkpointId: CheckpointId): string =>
	join(checkpointSnapshotDir(dataDir, checkpointId), "backup")
const snapshotBackupRelativePath = (checkpointId: CheckpointId): string => `snapshots/${checkpointId}/backup`
const snapshotControlRelativePath = (checkpointId: CheckpointId): string =>
	`snapshots/${checkpointId}/control.sqlite`
const snapshotBackupSqlPath = (checkpointId: CheckpointId): string =>
	`backups/${snapshotBackupRelativePath(checkpointId)}`

const controlValidationMatches = (
	left: EventingControlSnapshotValidation,
	right: EventingControlSnapshotValidation,
): boolean =>
	left.schemaVersion === right.schemaVersion &&
	left.projectionRevisions === right.projectionRevisions &&
	left.projectionFailures === right.projectionFailures &&
	left.stagedEvents === right.stagedEvents &&
	left.readyEvents === right.readyEvents

const assertContained = (root: string, candidate: string, label: string): string => {
	const absoluteRoot = resolve(root)
	const absoluteCandidate = resolve(candidate)
	const rel = relative(absoluteRoot, absoluteCandidate)
	if (rel === "" || rel === ".." || Str.startsWith(`..${sep}`)(rel) || isAbsolute(rel)) {
		throw new Error(`${label} escapes configured root`)
	}
	return absoluteCandidate
}

const assertNoSymlink = async (root: string, candidate: string): Promise<void> => {
	const absoluteRoot = resolve(root)
	const absoluteCandidate = assertContained(absoluteRoot, candidate, "checkpoint path")
	try {
		if ((await lstat(absoluteRoot)).isSymbolicLink()) {
			throw new Error(`refusing symlink checkpoint root: ${absoluteRoot}`)
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	const rel = relative(absoluteRoot, absoluteCandidate)
	let current = absoluteRoot
	for (const part of Str.split(sep)(rel)) {
		current = join(current, part)
		try {
			if ((await lstat(current)).isSymbolicLink()) {
				throw new Error(`refusing symlink in checkpoint path: ${current}`)
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			return
		}
	}
}

const assertRealDirectory = async (path: string, label: string): Promise<void> => {
	const info = await lstat(path)
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error(`${label} must be a real directory: ${path}`)
	}
}

const assertRealFile = async (path: string, label: string): Promise<void> => {
	const info = await lstat(path)
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new Error(`${label} must be a real file: ${path}`)
	}
}

const assertCheckpointInfrastructureSafe = async (dataDir: string): Promise<void> => {
	const live = resolve(dataDir)
	if (existsSync(live)) await assertRealDirectory(live, "live data directory")
	const root = checkpointRoot(dataDir)
	if (!existsSync(root)) return
	await assertRealDirectory(root, "checkpoint root")
	for (const child of ["snapshots", "operations", "pins", "quarantine", "retiring"]) {
		const path = join(root, child)
		if (existsSync(path)) await assertRealDirectory(path, `checkpoint ${child}`)
	}
	const statePath = checkpointStatePath(dataDir)
	if (existsSync(statePath)) await assertRealFile(statePath, "checkpoint state")
}

const xmlEscape = (value: string): string =>
	Str.replace(
		/'/g,
		"&apos;",
	)(
		Str.replace(
			/"/g,
			"&quot;",
		)(Str.replace(/>/g, "&gt;")(Str.replace(/</g, "&lt;")(Str.replace(/&/g, "&amp;")(value)))),
	)

const dataDirWithSlash = (dataDir: string): string => {
	const abs = resolve(dataDir)
	return Str.endsWith(sep)(abs) ? abs : `${abs}${sep}`
}

export const writeBackupConfig = (path: string, sourceDataDir?: string): void => {
	const sourceDisk = sourceDataDir
		? `
  <storage_configuration>
    <disks>
      <src>
        <path>${xmlEscape(dataDirWithSlash(sourceDataDir))}</path>
      </src>
    </disks>
  </storage_configuration>`
		: ""
	writeFileSync(
		path,
		`<clickhouse>
  <backups>
    <allowed_disk>${sourceDataDir ? "src" : "default"}</allowed_disk>
    <allowed_path>backups</allowed_path>
  </backups>${sourceDisk}
${MERGE_TREE_CONFIG_XML}
</clickhouse>
`,
		{ mode: 0o600 },
	)
}

export class LocalQueryError extends Schema.TaggedError<LocalQueryError>()("@maple/cli/LocalQueryError", {
	status: NonNegativeInt,
	detail: Schema.String,
	message: Schema.String,
	cause: Schema.String,
}) {}

const localQueryError = (status: number, detail: string, cause = detail): LocalQueryError =>
	new LocalQueryError({
		status,
		detail,
		message: `local query failed (${status})${detail ? `: ${detail}` : ""}`,
		cause,
	})

export const checkpointQueryUrl = (host: string, port: number): string =>
	`${serverUrl(host, port)}/local/query`

/** Exported for the timeout regression test only. */
export const postCheckpointBackup = (
	host: string,
	port: number,
	dataDir: string,
	checkpointId: CheckpointId,
): Effect.Effect<unknown, LocalQueryError, HttpClient.HttpClient> => {
	const url = `${serverUrl(host, port)}/local/checkpoint/backup`
	return Effect.gen(function* () {
		const token = yield* Effect.try({
			try: () => readMaintenanceToken(dataDir),
			catch: (error) => localQueryError(0, `failed to read maintenance token: ${errorMessage(error)}`),
		})
		const client = yield* HttpClient.HttpClient
		const request = HttpClientRequest.post(url).pipe(
			HttpClientRequest.setHeader(MAINTENANCE_TOKEN_HEADER, token),
			HttpClientRequest.bodyText(encodeJson({ checkpointId }), "application/json"),
		)
		const response = yield* client
			.execute(request)
			.pipe(Effect.mapError((error) => localQueryError(0, errorMessage(error), errorCause(error))))
		const responseText = yield* response.text.pipe(
			Effect.mapError((error) =>
				localQueryError(response.status, errorMessage(error), errorCause(error)),
			),
		)
		if (response.status < 200 || response.status >= 300)
			return yield* localQueryError(response.status, responseText)
		return yield* decodeJsonEffect(responseText).pipe(
			Effect.mapError((error) =>
				localQueryError(response.status, errorMessage(error), errorCause(error)),
			),
		)
	})
	// Deliberately NO client-side timeout. The server runs BACKUP through a
	// synchronous db.exec that cannot observe cancellation, so a timeout here
	// unwound checkpoint creation and released the maintenance lock while chDB
	// was still writing the snapshot — a retry would then quarantine/rename the
	// directory a live BACKUP was writing into. A large store legitimately backs
	// up for minutes; a dead server surfaces as a connection error instead.
}

export const isMissingBackupConfigurationError = (error: unknown): boolean => {
	const detail = Schema.is(LocalQueryError)(error)
		? error.detail
		: error instanceof Error
			? error.message
			: String(error)
	const lower = Str.toLowerCase(detail)
	const backupSpecific =
		Str.includes("backups.allowed_disk")(lower) ||
		Str.includes("backups.allowed_path")(lower) ||
		(Str.includes("backup")(lower) &&
			(Str.includes("not allowed")(lower) ||
				Str.includes("unknown disk")(lower) ||
				Str.includes("allowed disk")(lower)))
	return backupSpecific
}

const JsonRow = Schema.Record(Schema.String, Schema.Unknown)
const decodeJsonRow = Schema.decodeUnknownSync(JsonRow)

const readJsonRows = (text: string): ReadonlyArray<Record<string, unknown>> =>
	Arr.map(
		Arr.filter(
			Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
			(line) => line.length > 0,
		),
		(line) => {
			try {
				return decodeJsonRow(decodeJsonSync(line))
			} catch (error) {
				throw new Error(`invalid JSONEachRow result: ${errorMessage(error)}`)
			}
		},
	)

const countFrom = (rows: ReadonlyArray<Record<string, unknown>>): number => {
	const row = rows[0]
	if (row === undefined) throw new Error("count query returned no rows")
	const value = row["count()"] ?? row.count
	const count = typeof value === "number" ? value : Number(value ?? 0)
	if (!Number.isSafeInteger(count) || count < 0) throw new Error(`invalid count result: ${String(value)}`)
	return count
}

const queryCount = (db: Chdb, sql: string): number => countFrom(readJsonRows(db.query(sql)))

/** Counts are compared across separate chDB opens and raw tables expire whole
 * days by TTL, so a merge between two opens that straddle UTC midnight would
 * fail validation. The stop lives only in this process; nothing is persisted. */
const freezeBackgroundMerges = (db: Chdb): void => {
	db.exec("SYSTEM STOP TTL MERGES")
	db.exec("SYSTEM STOP MERGES")
}

const DayCountRowSchema = Schema.Struct({
	day: Schema.String,
	count: Schema.Union([Schema.Number, Schema.String]),
})
const decodeDayCountRow = Schema.decodeUnknownSync(DayCountRowSchema)
const TableDefinitionRowSchema = Schema.Struct({ name: Schema.String, engine_full: Schema.String })
const decodeTableDefinitionRow = Schema.decodeUnknownSync(TableDefinitionRowSchema)

/** Rows per UTC day and each table's TTL, so two measurements taken on different
 * days can still be compared on the days neither side's TTL could have touched. */
const measureRetainedDays = (db: Chdb, countedOn: string): RetainedDays => {
	const quoted = Arr.join(
		Arr.map(RAW_TELEMETRY_TTL_COLUMNS, ([table]) => `'${table}'`),
		", ",
	)
	const definitions = new Map(
		Arr.map(
			Arr.map(
				readJsonRows(
					db.query(
						`SELECT name, engine_full FROM system.tables WHERE database = 'default' AND name IN (${quoted})`,
					),
				),
				(row) => decodeTableDefinitionRow(row),
			),
			(row) => [row.name, row.engine_full] as const,
		),
	)
	const tables: Record<string, RetainedDays["tables"][string]> = {}
	for (const [table, column] of RAW_TELEMETRY_TTL_COLUMNS) {
		const days: Record<string, number> = {}
		for (const row of readJsonRows(
			db.query(
				`SELECT toString(toDate(${column}, 'UTC')) AS day, count() AS count FROM ${table} GROUP BY day`,
			),
		)) {
			const decoded = decodeDayCountRow(row)
			days[decoded.day] = countFrom([{ count: decoded.count }])
		}
		tables[table] = { ttlDays: ttlDaysFromDefinition(definitions.get(table) ?? ""), days }
	}
	return { countedOn, tables }
}

/** A compared day must be at least this many days from expiry on the later measurement day. */
const RETAINED_MARGIN_DAYS = 2
const VALIDATION_DAY_MS = 86_400_000

/** Opening a store lets TTL merges drop expired rows before merges can be stopped,
 * so days near or past expiry are left out; every other day must match exactly. */
export const retainedDaysMatch = (left: RetainedDays, right: RetainedDays): boolean => {
	const comparedOn = left.countedOn > right.countedOn ? left.countedOn : right.countedOn
	const comparedMs = Date.parse(`${comparedOn}T00:00:00Z`)
	return Arr.every(RAW_TELEMETRY_TTL_COLUMNS, ([table]) => {
		const leftTable = left.tables[table]
		const rightTable = right.tables[table]
		if (leftTable === undefined || rightTable === undefined) return leftTable === rightTable
		// The shorter TTL decides which days either side may already have dropped.
		const knownTtls = Arr.filter(
			[leftTable.ttlDays, rightTable.ttlDays],
			(days): days is number => days !== null,
		)
		const ttlDays = knownTtls.length === 0 ? null : Math.min(...knownTtls)
		const firstKept =
			ttlDays === null
				? null
				: Str.slice(
						0,
						10,
					)(
						new Date(
							comparedMs - Math.max(ttlDays - RETAINED_MARGIN_DAYS, 0) * VALIDATION_DAY_MS,
						).toISOString(),
					)
		const days = new Set([...Rec.keys(leftTable.days), ...Rec.keys(rightTable.days)])
		return Arr.every(
			[...days],
			(day) =>
				(firstKept !== null && day < firstKept) ||
				(leftTable.days[day] ?? 0) === (rightTable.days[day] ?? 0),
		)
	})
}

const validateRestoredDatabase = (db: Chdb): CheckpointValidation => ({
	validatedAt: new Date().toISOString(),
	traces: queryCount(db, "SELECT count() FROM traces"),
	logs: queryCount(db, "SELECT count() FROM logs"),
	metricsSum: queryCount(db, "SELECT count() FROM metrics_sum"),
	metricsGauge: queryCount(db, "SELECT count() FROM metrics_gauge"),
	metricsHistogram: queryCount(db, "SELECT count() FROM metrics_histogram"),
	metricsExponentialHistogram: queryCount(db, "SELECT count() FROM metrics_exponential_histogram"),
	materializedViews: queryCount(
		db,
		"SELECT count() FROM system.tables WHERE database = 'default' AND engine = 'MaterializedView'",
	),
	retained: measureRetainedDays(db, Str.slice(0, 10)(new Date().toISOString())),
})

/** Open and validate a restored store in the current process. Production
 * restore calls this only from the dedicated child-process entrypoint in
 * `bin.ts`; keeping it synchronous ensures the child exits only after chDB has
 * closed cleanly. */
export const validateCheckpointDataDir = (dataDir: string): CheckpointValidation => {
	const resolvedDataDir = resolve(dataDir)
	if (!isAbsolute(dataDir) || resolvedDataDir !== dataDir) {
		throw new Error("checkpoint reopen probe requires a normalized absolute data directory")
	}
	if (!existsSync(resolvedDataDir)) {
		throw new Error("checkpoint reopen probe data directory is missing")
	}
	const info = lstatSync(resolvedDataDir)
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error("checkpoint reopen probe data directory is not a real directory")
	}
	const db = Chdb.open({
		dataDir: resolvedDataDir,
		schemaSql,
		bootstrapSchema: false,
	})
	try {
		freezeBackgroundMerges(db)
		return validateRestoredDatabase(db)
	} finally {
		db.close()
	}
}

const dirSize = async (path: string): Promise<number> => {
	let total = 0
	const entries = await readdir(path, { withFileTypes: true })
	for (const entry of entries) {
		const child = join(path, entry.name)
		if (entry.isSymbolicLink()) throw new Error(`refusing symlink in checkpoint backup: ${child}`)
		if (entry.isDirectory()) total += await dirSize(child)
		else if (entry.isFile()) total += (await stat(child)).size
		else throw new Error(`refusing unsupported checkpoint entry: ${child}`)
	}
	return total
}

const parseValidation = (value: unknown): CheckpointValidation => {
	try {
		return Schema.decodeUnknownSync(CheckpointValidationSchema)(value)
	} catch (error) {
		throw new Error(`invalid checkpoint validation: ${errorMessage(error)}`)
	}
}

const validationCountsMatch = (left: CheckpointValidation, right: CheckpointValidation): boolean =>
	left.retained !== undefined && right.retained !== undefined
		? left.materializedViews === right.materializedViews &&
			retainedDaysMatch(left.retained, right.retained)
		: exactCountsMatch(left, right)

const exactCountsMatch = (left: CheckpointValidation, right: CheckpointValidation): boolean =>
	left.traces === right.traces &&
	left.logs === right.logs &&
	left.metricsSum === right.metricsSum &&
	left.metricsGauge === right.metricsGauge &&
	left.metricsHistogram === right.metricsHistogram &&
	left.metricsExponentialHistogram === right.metricsExponentialHistogram &&
	left.materializedViews === right.materializedViews

/** Re-exec Maple and prove a wholly fresh process can load the restored
 * representation. A successful query in the restoring connection is not
 * sufficient: chDB's persisted metadata is loaded again only on process start. */
const validateRestoredDatabaseInFreshProcess = (
	dataDir: string,
	expected: CheckpointValidation,
): CheckpointValidation => {
	const entry = process.argv[1]
	const childArgs = entry && !Str.startsWith("/$bunfs")(entry) ? [entry] : []
	const child = spawnSync(process.execPath, childArgs, {
		env: { ...process.env, [CHECKPOINT_REOPEN_PROBE_ENV]: resolve(dataDir) },
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	})
	const stderr = Str.trim(child.stderr)
	if (child.error) {
		throw new Error(`fresh-process checkpoint reopen probe failed to run: ${child.error.message}`)
	}
	if (child.status !== 0) {
		throw new Error(
			`fresh-process checkpoint reopen probe failed${child.signal ? ` (${child.signal})` : ""}` +
				(stderr ? `: ${Str.slice(-4096)(stderr)}` : ""),
		)
	}
	let parsed: CheckpointValidation
	try {
		parsed = parseValidation(decodeJsonSync(Str.trim(child.stdout)))
	} catch (error) {
		throw new Error(
			`fresh-process checkpoint reopen probe returned invalid output: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	if (!validationCountsMatch(expected, parsed)) {
		throw new Error("fresh-process checkpoint reopen validation does not match the restoring process")
	}
	return parsed
}

/**
 * How far a manifest is held to the running build.
 *
 * `"build"`: the checkpoint must be restorable by this binary — same chDB and
 * same schema fingerprint. `"registry"`: only the registry's own integrity
 * counts (ids, paths, sizes, digests). A checkpoint an older build wrote is
 * still a sound registry entry that can sit as `previous` and be retired; held
 * to `"build"` it poisoned the store instead — every `maple checkpoint` after a
 * schema bump re-validated it and refused, and the same gate marked restore
 * unsafe, so the only exit was `maple start --reset`.
 */
export type ManifestCompatibility = "build" | "registry"

/**
 * `sourceDataDir` is provenance only. A snapshot is bound to its registry by
 * where it lives (`<dataDir>/backups/snapshots/<id>`, checked below), so a data
 * dir moved as a whole keeps every checkpoint restorable.
 */
export const parseCheckpointManifest = (
	value: unknown,
	expectedCheckpointId?: CheckpointId,
	compatibility: ManifestCompatibility = "build",
): CheckpointManifest => {
	let manifest: CheckpointManifest
	try {
		manifest = Schema.decodeUnknownSync(CheckpointManifestSchema)(value)
	} catch (error) {
		throw new Error(`unsupported or malformed checkpoint manifest: ${errorMessage(error)}`)
	}
	if (expectedCheckpointId && manifest.checkpointId !== expectedCheckpointId) {
		throw new Error("checkpoint manifest ID does not match its snapshot directory")
	}
	if (!isAbsolute(manifest.sourceDataDir)) {
		throw new Error("checkpoint sourceDataDir must be absolute")
	}
	if (manifest.backupRelativePath !== snapshotBackupRelativePath(manifest.checkpointId)) {
		throw new Error("checkpoint backup path does not match its immutable ID")
	}
	if (
		manifest.formatVersion === MANIFEST_FORMAT_VERSION &&
		manifest.controlRelativePath !== snapshotControlRelativePath(manifest.checkpointId)
	) {
		throw new Error("checkpoint control-store path does not match its immutable ID")
	}
	if (compatibility === "registry") return manifest
	if (manifest.chdbVersion !== CHDB_VERSION) {
		throw new Error(
			`checkpoint chDB version mismatch (checkpoint: ${manifest.chdbVersion}; build: ${CHDB_VERSION})`,
		)
	}
	if (manifest.schemaFingerprint !== SCHEMA_FINGERPRINT) {
		throw new Error(
			`checkpoint schema mismatch (checkpoint: ${manifest.schemaFingerprint}; build: ${SCHEMA_FINGERPRINT})`,
		)
	}
	return manifest
}

export const parseCheckpointState = (value: unknown): CheckpointState => {
	let state: CheckpointState
	try {
		state = Schema.decodeUnknownSync(CheckpointStateSchema)(value)
	} catch (error) {
		throw new Error(`unsupported or malformed checkpoint state: ${errorMessage(error)}`)
	}
	if (state.previous === state.current) {
		throw new Error("checkpoint current and previous IDs must differ")
	}
	return state
}

const readStateFileOptional = async (dataDir: string): Promise<CheckpointState | null> => {
	try {
		await assertCheckpointInfrastructureSafe(dataDir)
		return parseCheckpointState(decodeJsonSync(await readFile(checkpointStatePath(dataDir), "utf8")))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
}

const checkpointLikePaths = async (dataDir: string): Promise<string[]> => {
	const root = checkpointRoot(dataDir)
	try {
		const entries = await readdir(root, { withFileTypes: true })
		const unsafe: string[] = []
		for (const entry of entries) {
			if (entry.name === "state.json" || entry.name === "quarantine") continue
			const path = join(root, entry.name)
			if (["snapshots", "operations", "pins", "retiring"].includes(entry.name)) {
				if (!entry.isDirectory() || (await readdir(path)).length > 0) unsafe.push(path)
				continue
			}
			unsafe.push(path)
		}
		return unsafe
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
}

const assertNoLegacyLayout = (dataDir: string): void => {
	const legacy = Arr.filter(
		Arr.map(["building", "current", "previous"], (name) => join(checkpointRoot(dataDir), name)),
		existsSync,
	)
	if (legacy.length > 0) {
		throw new Error(
			`legacy preview checkpoint layout detected; refusing to infer or migrate state. Preserve and move aside after inspection: ${Arr.join(legacy, ", ")}`,
		)
	}
}

export const readCheckpointState = async (dataDir: string): Promise<CheckpointState> => {
	assertNoLegacyLayout(dataDir)
	const state = await readStateFileOptional(dataDir)
	if (!state) {
		const paths = await checkpointLikePaths(dataDir)
		throw new Error(
			paths.length === 0
				? `checkpoint state not found at ${checkpointStatePath(dataDir)}`
				: `checkpoint state missing while checkpoint data exists; refusing to infer selection: ${Arr.join(paths, ", ")}`,
		)
	}
	await resolveCheckpoint(dataDir, state.current, state)
	// `previous` is only ever retired from here, never restored by this path, so
	// one an older build wrote must not make the whole registry unreadable.
	if (state.previous) await resolveCheckpoint(dataDir, state.previous, state, "registry")
	return state
}

/**
 * Whether `maple restore` has anything to restore, and if not, why.
 *
 * Checkpoints are only ever created by the explicit `maple checkpoint` command,
 * so "none" is the ordinary state for a store nobody has checkpointed — not a
 * fault. Recovery advice has to branch on it: telling someone to run
 * `maple restore --yes` when no checkpoint exists sends them into a dead end
 * where every suggested command fails.
 */
export type CheckpointAvailability =
	| { readonly available: true; readonly checkpointId: CheckpointId }
	| { readonly available: false; readonly reason: "none" }
	| { readonly available: false; readonly reason: "unusable"; readonly detail: string }
	/**
	 * The registry is intact, but another maple build (older or newer) took the current checkpoint
	 * and this one cannot restore it. `restoreWith` is the release that took it, or null when that
	 * is this same version or a dev build, so no release is known to restore it.
	 */
	| {
			readonly available: false
			readonly reason: "other_build"
			readonly checkpointId: CheckpointId
			readonly restoreWith: string | null
			readonly detail: string
	  }

/** A release that differs from this build, so installing it can change the outcome. */
const releaseThatTook = (mapleVersion: string): string | null =>
	mapleVersion === MAPLE_VERSION || mapleVersion === "dev" ? null : mapleVersion

/** The current checkpoint when the registry only fails this build's schema or chDB gate. */
const currentFromOtherBuild = async (dataDir: string): Promise<ResolvedCheckpoint | undefined> => {
	try {
		const state = await readStateFileOptional(dataDir)
		if (!state) return undefined
		const current = await resolveCheckpoint(dataDir, state.current, state, "registry")
		if (state.previous) await resolveCheckpoint(dataDir, state.previous, state, "registry")
		return current
	} catch {
		return undefined
	}
}

export const checkpointAvailability = async (dataDir: string): Promise<CheckpointAvailability> => {
	try {
		const state = await readCheckpointState(dataDir)
		return { available: true, checkpointId: state.current }
	} catch (error) {
		const detail = errorMessage(error)
		const otherBuild = await currentFromOtherBuild(dataDir)
		if (otherBuild !== undefined) {
			return {
				available: false,
				reason: "other_build",
				checkpointId: otherBuild.checkpointId,
				restoreWith: releaseThatTook(otherBuild.manifest.mapleVersion),
				detail,
			}
		}
		try {
			// A present-but-unreadable state file, or stray checkpoint data beside a
			// missing one, is a fault to surface rather than an empty registry.
			if (
				!existsSync(checkpointStatePath(dataDir)) &&
				(await checkpointLikePaths(dataDir)).length === 0
			) {
				return { available: false, reason: "none" }
			}
		} catch {
			// Fall through: an unreadable registry is itself "unusable".
		}
		return { available: false, reason: "unusable", detail }
	}
}

const resolveCheckpointById = async (
	dataDir: string,
	checkpointId: CheckpointId,
	compatibility: ManifestCompatibility = "build",
): Promise<ResolvedCheckpoint> => {
	await assertCheckpointInfrastructureSafe(dataDir)
	const snapshotDir = checkpointSnapshotDir(dataDir, checkpointId)
	const snapshotsRoot = checkpointSnapshotsRoot(dataDir)
	await assertNoSymlink(checkpointRoot(dataDir), snapshotsRoot)
	await assertNoSymlink(snapshotsRoot, snapshotDir)
	await assertNoSymlink(snapshotsRoot, snapshotManifestPath(dataDir, checkpointId))
	await assertNoSymlink(snapshotsRoot, snapshotBackupDir(dataDir, checkpointId))
	await assertRealDirectory(snapshotDir, "checkpoint snapshot")
	await assertRealFile(snapshotManifestPath(dataDir, checkpointId), "checkpoint manifest")
	const manifest = parseCheckpointManifest(
		decodeJsonSync(await readFile(snapshotManifestPath(dataDir, checkpointId), "utf8")),
		checkpointId,
		compatibility,
	)
	const backupDir = snapshotBackupDir(dataDir, checkpointId)
	await assertRealDirectory(backupDir, "checkpoint backup")
	const actualBackupBytes = await dirSize(backupDir)
	if (actualBackupBytes !== manifest.backupBytes) {
		throw new Error(
			`checkpoint backup size mismatch (manifest: ${manifest.backupBytes}; actual: ${actualBackupBytes})`,
		)
	}
	const controlPath = eventingControlSnapshotPath(dataDir, checkpointId)
	if (manifest.formatVersion === MANIFEST_FORMAT_VERSION) {
		await assertNoSymlink(snapshotsRoot, controlPath)
		await assertRealFile(controlPath, "checkpoint eventing control snapshot")
		const controlBytes = (await stat(controlPath)).size
		if (controlBytes !== manifest.controlBytes)
			throw new Error(
				`checkpoint control-store size mismatch (manifest: ${manifest.controlBytes}; actual: ${controlBytes})`,
			)
		const controlSha256 = await sha256File(controlPath)
		if (controlSha256 !== manifest.controlSha256)
			throw new Error("checkpoint control-store digest mismatch")
		const controlValidation = await Effect.runPromise(validateControlSnapshot(controlPath))
		if (!controlValidationMatches(manifest.controlValidation, controlValidation))
			throw new Error("checkpoint control-store validation does not match its manifest")
	} else if (existsSync(controlPath)) {
		throw new Error("legacy checkpoint contains an unsigned eventing control snapshot")
	}
	return {
		checkpointId,
		dataDir: resolve(dataDir),
		snapshotDir,
		backupDir,
		backupSqlPath: snapshotBackupSqlPath(checkpointId),
		manifest,
	}
}

/** Resolve one snapshot by id against the registry's own integrity only,
 * without requiring `current` to be restorable by this build. */
export const resolveCheckpointInRegistry = (
	dataDir: string,
	checkpointId: CheckpointId,
): Promise<ResolvedCheckpoint> => resolveCheckpointById(dataDir, checkpointId, "registry")

export const resolveCheckpoint = async (
	dataDir: string,
	selector: "current" | "previous" | CheckpointId = "current",
	knownState?: CheckpointState,
	compatibility: ManifestCompatibility = "build",
): Promise<ResolvedCheckpoint> => {
	const state = knownState ?? (await readCheckpointState(dataDir))
	const checkpointId =
		selector === "current" ? state.current : selector === "previous" ? state.previous : selector
	if (!checkpointId) throw new Error("no previous checkpoint is selected")
	return resolveCheckpointById(dataDir, checkpointId, compatibility)
}

const restoreResolvedInto = async (
	resolvedCheckpoint: ResolvedCheckpoint,
	targetDataDir: string,
): Promise<{ readonly db: Chdb; readonly validation: CheckpointValidation }> => {
	const scratchParent = dirname(targetDataDir)
	const scratchConfig = join(scratchParent, `checkpoint-${randomUUID()}.xml`)
	writeBackupConfig(scratchConfig, resolvedCheckpoint.dataDir)
	let db: Chdb | undefined
	try {
		db = Chdb.open({
			dataDir: targetDataDir,
			schemaSql,
			configFile: scratchConfig,
			bootstrapSchema: false,
		})
		db.exec("CREATE DATABASE IF NOT EXISTS default")
		// Before RESTORE in case the stop covers tables created later, and again
		// after it for the tables RESTORE attached.
		freezeBackgroundMerges(db)
		db.exec(
			`RESTORE DATABASE default FROM Disk('src', '${resolvedCheckpoint.backupSqlPath}') ` +
				"SETTINGS allow_different_database_def=1",
		)
		freezeBackgroundMerges(db)
		if (resolvedCheckpoint.manifest.formatVersion === MANIFEST_FORMAT_VERSION) {
			await Effect.runPromise(
				restoreControlSnapshot(join(resolvedCheckpoint.snapshotDir, "control.sqlite"), targetDataDir),
			)
		} else {
			// A legacy checkpoint has no control snapshot: open and close to create an empty store.
			await Effect.runPromise(Effect.scoped(Effect.asVoid(openControlStore(targetDataDir))))
		}
		return { db, validation: validateRestoredDatabase(db) }
	} catch (error) {
		db?.close()
		throw error
	} finally {
		rmSync(scratchConfig, { force: true })
	}
}

export const withRestoredCheckpoint = async <A>(
	resolvedCheckpoint: ResolvedCheckpoint,
	options: {
		/** Required: a full store is restored here, so it must be a real volume
		 * with room for it (never tmpfs by default). */
		readonly scratchRoot: string
		readonly cleanup?: "always" | "never"
		/**
		 * A caller-supplied deterministic subdirectory name beneath scratchRoot,
		 * instead of the default random `maple-checkpoint-<uuid>`. Used by the
		 * archive generation journal so an interrupted operation records the exact
		 * scratch path it owns and reconciliation can remove only that path.
		 * Must be a single path segment (no separators) and not already in use.
		 */
		readonly scratchSubdir?: string
		/**
		 * Invoked after the owned scratch directory is created (and synced) but
		 * BEFORE the checkpoint is restored into it. Used by the archive journal
		 * to advance its phase to "scratch-allocated" so a kill during restore is
		 * reconcilable. No-op for non-archive callers.
		 */
		readonly beforeRestore?: (scratchDataDir: string) => void | Promise<void>
	},
	use: (restored: {
		readonly checkpointId: CheckpointId
		readonly manifest: CheckpointManifest
		readonly scratchDataDir: string
		readonly db: Chdb
		readonly validation: CheckpointValidation
	}) => A | Promise<A>,
): Promise<A> => {
	const scratchRoot = resolve(options.scratchRoot)
	const sourceDataDir = resolve(resolvedCheckpoint.dataDir)
	const sourceRelation = relative(sourceDataDir, scratchRoot)
	if (
		scratchRoot === sourceDataDir ||
		(sourceRelation !== "" && sourceRelation !== ".." && !Str.startsWith(`..${sep}`)(sourceRelation))
	) {
		throw new Error("scratch root must not be the live data directory or one of its descendants")
	}
	if (existsSync(scratchRoot) && (await lstat(scratchRoot)).isSymbolicLink()) {
		throw new Error(`scratch root must not be a symlink: ${scratchRoot}`)
	}
	await mkdir(scratchRoot, { recursive: true })
	const scratchParentName = options.scratchSubdir ?? `maple-checkpoint-${randomUUID()}`
	// A deterministic scratchSubdir (archive journal) must be a single path
	// segment so it cannot escape the scratch root, and must not already exist so
	// reuse after a crash is unambiguous (the caller reconciles the prior op
	// before allocating a new one).
	if (options.scratchSubdir !== undefined) {
		if (
			scratchParentName.length === 0 ||
			Str.includes(sep)(scratchParentName) ||
			Str.includes("/")(scratchParentName) ||
			scratchParentName === "." ||
			scratchParentName === ".."
		) {
			throw new Error(`invalid scratch subdirectory: ${scratchParentName}`)
		}
	}
	const scratchParent = join(scratchRoot, scratchParentName)
	await mkdir(scratchParent, { mode: 0o700 })
	const scratchDataDir = join(scratchParent, "data")
	let db: Chdb | undefined
	try {
		// The owned scratch dir now exists. Give the caller (archive journal) a
		// seam to durably record that fact BEFORE the restore begins, so a kill
		// mid-restore leaves a reconcilable "scratch-allocated" phase.
		if (options.beforeRestore) await options.beforeRestore(scratchDataDir)
		const restored = await restoreResolvedInto(resolvedCheckpoint, scratchDataDir)
		db = restored.db
		return await use({
			checkpointId: resolvedCheckpoint.checkpointId,
			manifest: resolvedCheckpoint.manifest,
			scratchDataDir,
			db,
			validation: restored.validation,
		})
	} finally {
		db?.close()
		if (options.cleanup !== "never") await rm(scratchParent, { recursive: true, force: true })
	}
}

const parseOperation = (value: unknown): CheckpointOperation => {
	const operation = Schema.decodeUnknownSync(CheckpointOperationSchema)(value)
	const { baseRevision, baseCurrent, basePrevious } = operation
	if ((baseRevision === null) !== (baseCurrent === null)) {
		throw new Error("checkpoint operation has an inconsistent base state")
	}
	if (baseCurrent === null && basePrevious !== null) {
		throw new Error("checkpoint operation cannot have a previous checkpoint without a current checkpoint")
	}
	if (baseCurrent !== null && baseCurrent === basePrevious) {
		throw new Error("checkpoint operation base current and previous must differ")
	}
	return operation
}

const writeOperation = async (
	dataDir: string,
	operation: CheckpointOperation,
	faults: DurabilityFaults = {},
): Promise<void> => durableJson(operationPath(dataDir, operation.operationId), operation, faults)

const preserveCompletedOperation = async (
	dataDir: string,
	operationDirPath: string,
	operationId: CheckpointOperationId,
	faults: DurabilityFaults = {},
): Promise<void> => {
	const quarantineRoot = checkpointQuarantineRoot(dataDir)
	if (existsSync(quarantineRoot)) {
		await assertNoSymlink(checkpointRoot(dataDir), quarantineRoot)
		await assertRealDirectory(quarantineRoot, "checkpoint quarantine")
	}
	await ensurePrivateDirectory(quarantineRoot)
	const preserved = join(quarantineRoot, `completed-operation-${operationId}-${randomUUID()}`)
	await durableRename(operationDirPath, preserved, faults)
	await faults.afterCompletedOperationPreserved?.(preserved)
}

const PROCESS_INSTANCE_ID = randomUUID()
const ORPHANED_LOCK_GRACE_MS = 60_000

// Only the holder's identity decides liveness, so a record written by another
// format version still protects a live holder.
const LockHolderSchema = Schema.Struct({
	pid: NonNegativeInt,
	instanceId: Schema.optionalKey(Schema.String),
})
type LockHolder = typeof LockHolderSchema.Type
const decodeLockHolder = Schema.decodeUnknownOption(Schema.fromJsonString(LockHolderSchema))

/** Is a checkpoint/restore/archive operation holding this store's maintenance lock? Read
 *  from disk, since the server itself may be too busy in `BACKUP` to answer. */
export const maintenanceInProgress = (dataDir: string): boolean =>
	Effect.runSync(
		Effect.try({
			try: () => readFileSync(join(maintenanceLockPath(dataDir), "owner.json"), "utf8"),
			catch: syscallError,
		}).pipe(
			Effect.map((raw) => Option.exists(decodeLockHolder(raw), (owner) => isProcessAlive(owner.pid))),
			Effect.orElseSucceed(() => false),
		),
	)

// Only an absent record can prove a crash leftover; unreadable or undecodable
// records may belong to a live holder, so they stay "uncertain".
const readMaintenanceOwner = (lockPath: string): Promise<LockHolder | "absent" | "uncertain"> => {
	const ownerPath = join(lockPath, "owner.json")
	return assertRealFile(ownerPath, "maintenance lock owner")
		.then(async () =>
			Schema.decodeUnknownSync(LockHolderSchema)(decodeJsonSync(await readFile(ownerPath, "utf8"))),
		)
		.catch((error: unknown): "absent" | "uncertain" =>
			errnoCode(error) === "ENOENT" ? "absent" : "uncertain",
		)
}

const lockIsOlderThan = (lockPath: string, ms: number): Promise<boolean> =>
	stat(lockPath).then(
		(info) => Date.now() - info.mtimeMs > ms,
		() => false,
	)

/** Our own PID only counts as live when the record names this process
 *  instance; otherwise an earlier container run wrote it under a reused PID. */
const maintenanceOwnerIsLive = async (owner: LockHolder, lockPath: string): Promise<boolean> =>
	// Records without an instance id come from builds that never heartbeat, so
	// only PID liveness can judge them (our PID is alive, so they are refused).
	owner.pid !== process.pid || owner.instanceId === undefined
		? owner.pid === process.pid || isProcessAlive(owner.pid)
		: owner.instanceId === PROCESS_INSTANCE_ID ||
			!(await lockIsOlderThan(lockPath, ORPHANED_LOCK_GRACE_MS))

const LOCK_HEARTBEAT_MS = 10_000
const LOCK_HEARTBEAT_SOURCE = `const { workerData } = require("node:worker_threads")
const { utimes } = require("node:fs/promises")
const beat = () => { const now = new Date(); utimes(workerData.path, now, now).catch(() => {}) }
setInterval(beat, workerData.intervalMs)`

/** Keeps the lock dir's mtime fresh while held. It runs on a worker so a
 *  synchronous chDB BACKUP on the main thread cannot stall it. */
const startLockHeartbeat = (lockPath: string, intervalMs: number): (() => Promise<void>) => {
	const worker = new Worker(LOCK_HEARTBEAT_SOURCE, {
		eval: true,
		workerData: { path: lockPath, intervalMs },
	})
	worker.unref()
	return () => worker.terminate().then(() => undefined)
}

const acquireMaintenance = async (
	dataDir: string,
	operationId: CheckpointOperationId,
	heartbeatMs: number = LOCK_HEARTBEAT_MS,
): Promise<() => Promise<void>> => {
	const lockPath = maintenanceLockPath(dataDir)
	if (existsSync(lockPath)) await assertRealDirectory(lockPath, "maintenance lock")
	// The lock is a *sibling* of the data dir, so its parent (`~/.maple`) may not
	// exist yet — on a fresh CI runner it never does, and the bare mkdir below
	// failed with ENOENT before the lock could be taken.
	await mkdir(dirname(lockPath), { recursive: true })
	try {
		await mkdir(lockPath, { mode: 0o700 })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
		const owner = await readMaintenanceOwner(lockPath)
		if (owner === "absent" || owner === "uncertain") {
			// The owner record is written right after the lock dir, so an old lock
			// with no record at all is a crash leftover, never a live holder.
			if (owner === "uncertain" || !(await lockIsOlderThan(lockPath, ORPHANED_LOCK_GRACE_MS))) {
				throw new Error(`maintenance lock is present but ownership is uncertain: ${lockPath}`)
			}
		} else if (await maintenanceOwnerIsLive(owner, lockPath)) {
			throw new MaintenanceLockBusyError({
				lockPath,
				pid: owner.pid,
				message:
					`another Maple maintenance operation is active (PID ${owner.pid}). ` +
					`If no Maple process uses this store (for example after a container restart), remove ${lockPath} and retry.`,
			})
		}
		const quarantinedLock = `${lockPath}.quarantine-${randomUUID()}`
		await durableRename(lockPath, quarantinedLock)
		await mkdir(lockPath, { mode: 0o700 })
	}
	const owner: MaintenanceOwner = {
		formatVersion: 1,
		operationId,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		instanceId: PROCESS_INSTANCE_ID,
	}
	await durableJson(join(lockPath, "owner.json"), owner)
	const stopHeartbeat = startLockHeartbeat(lockPath, heartbeatMs)
	return async () => {
		await stopHeartbeat()
		const ownerPath = join(lockPath, "owner.json")
		await assertRealFile(ownerPath, "maintenance lock owner")
		const current = Schema.decodeUnknownSync(MaintenanceOwnerSchema)(
			decodeJsonSync(await readFile(ownerPath, "utf8")),
		)
		if (current.operationId !== operationId || current.pid !== process.pid) {
			throw new Error(`maintenance lock ownership changed unexpectedly: ${lockPath}`)
		}
		await rm(lockPath, { recursive: true })
		await syncDirectory(dirname(lockPath))
	}
}

const withMaintenance = <A, E, R>(
	dataDir: string,
	operationId: CheckpointOperationId,
	onAcquireError: (error: unknown) => E,
	use: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.acquireRelease(
		Effect.tryPromise({
			try: () => acquireMaintenance(dataDir, operationId),
			catch: onAcquireError,
		}),
		(release) => Effect.promise(release),
	).pipe(Effect.flatMap(use), Effect.scoped, Effect.uninterruptible)

export const reconcileCheckpointOperations = async (
	dataDir: string,
	faults: DurabilityFaults = {},
): Promise<void> => {
	await assertCheckpointInfrastructureSafe(dataDir)
	const state = await readStateFileOptional(dataDir)
	const operationsRoot = checkpointOperationsRoot(dataDir)
	if (existsSync(operationsRoot)) {
		await assertNoSymlink(checkpointRoot(dataDir), operationsRoot)
		await assertRealDirectory(operationsRoot, "checkpoint operations")
	}
	let entries
	try {
		entries = await readdir(operationsRoot, { withFileTypes: true })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		throw error
	}
	if (entries.length === 0) return
	if (entries.length !== 1) {
		throw new Error(
			`multiple checkpoint operations require operator inspection: ${Arr.join(
				Arr.map(entries, (entry) => join(operationsRoot, entry.name)),
				", ",
			)}`,
		)
	}
	const entry = entries[0]
	if (entry === undefined) return
	if (!entry.isDirectory() || !Str.startsWith("checkpoint-")(entry.name)) {
		throw new Error(`unrecognized checkpoint operation debris: ${join(operationsRoot, entry.name)}`)
	}
	const entryOperationId = validateOperationId(
		Str.slice("checkpoint-".length)(entry.name),
		"operation directory",
	)
	const entryDir = join(operationsRoot, entry.name)
	const intentPath = join(entryDir, "intent.json")
	await assertNoSymlink(operationsRoot, entryDir)
	await assertNoSymlink(operationsRoot, intentPath)
	await assertRealDirectory(entryDir, "checkpoint operation")
	await assertRealFile(intentPath, "checkpoint operation intent")
	const operation = parseOperation(decodeJsonSync(await readFile(intentPath, "utf8")))
	if (operation.operationId !== entryOperationId) {
		throw new Error(
			`checkpoint operation identity mismatch (directory: ${entryOperationId}; intent: ${operation.operationId})`,
		)
	}

	const baseMatches =
		operation.baseRevision === null
			? state === null
			: state !== null &&
				state.revision === operation.baseRevision &&
				state.current === operation.baseCurrent &&
				state.previous === operation.basePrevious
	const expectedMatches =
		state !== null &&
		state.revision === operation.operationId &&
		state.current === operation.checkpointId &&
		state.previous === operation.baseCurrent
	const snapshot = checkpointSnapshotDir(dataDir, operation.checkpointId)
	const manifestPath = snapshotManifestPath(dataDir, operation.checkpointId)

	if (existsSync(manifestPath)) {
		const resolved = await resolveCheckpointById(dataDir, operation.checkpointId)
		if (resolved.manifest.operationId !== operation.operationId) {
			throw new Error("checkpoint manifest operation identity does not match its operation")
		}
		if (!baseMatches && !expectedMatches) {
			throw new Error("checkpoint operation base no longer matches authoritative state")
		}
		if (baseMatches) {
			if (!["backup-complete", "manifest-complete"].includes(operation.phase)) {
				throw new Error(`checkpoint operation phase ${operation.phase} cannot publish its snapshot`)
			}
			if (operation.baseCurrent) await resolveCheckpointById(dataDir, operation.baseCurrent, "registry")
			if (operation.basePrevious)
				await resolveCheckpointById(dataDir, operation.basePrevious, "registry")
			const manifestComplete: CheckpointOperation = {
				...operation,
				phase: "manifest-complete",
			}
			await writeOperation(dataDir, manifestComplete)
			const nextState: CheckpointState = {
				formatVersion: 1,
				revision: operation.operationId,
				current: operation.checkpointId,
				previous: operation.baseCurrent,
				committedAt: new Date().toISOString(),
			}
			await durableJson(checkpointStatePath(dataDir), nextState)
		}
		const publishedState = await readCheckpointState(dataDir)
		if (
			publishedState.revision !== operation.operationId ||
			publishedState.current !== operation.checkpointId ||
			publishedState.previous !== operation.baseCurrent
		) {
			throw new Error("checkpoint operation publication did not produce its exact intended state")
		}
		let retirement: string | null = null
		if (operation.phase === "retention-complete") {
			const candidate = join(checkpointRetiringRoot(dataDir), `retirement-${operation.operationId}`)
			retirement = existsSync(candidate) ? candidate : null
		} else {
			await writeOperation(dataDir, { ...operation, phase: "pointer-complete" })
			retirement = await retireCheckpointIfEligible(
				dataDir,
				operation.basePrevious,
				publishedState,
				operation.operationId,
			)
			await writeOperation(dataDir, { ...operation, phase: "retention-complete" })
		}
		await removeCompletedRetirement(retirement, faults)
		await preserveCompletedOperation(dataDir, entryDir, operation.operationId, faults)
		return
	}

	if (!baseMatches || !["intent", "backup-complete"].includes(operation.phase)) {
		throw new Error("checkpoint operation is missing its manifest in an unsafe state")
	}
	const quarantineRoot = checkpointQuarantineRoot(dataDir)
	if (existsSync(quarantineRoot)) {
		await assertNoSymlink(checkpointRoot(dataDir), quarantineRoot)
		await assertRealDirectory(quarantineRoot, "checkpoint quarantine")
	}
	if (existsSync(snapshot)) {
		await assertNoSymlink(checkpointSnapshotsRoot(dataDir), snapshot)
		await assertRealDirectory(snapshot, "incomplete checkpoint snapshot")
		// Never published and referenced by nothing, but a full store copy: keeping
		// one per failed refresh filled the disk. A crash mid-removal leaves the
		// operation in place, so the next reconcile repeats this.
		await rm(snapshot, { recursive: true })
		await syncDirectory(checkpointSnapshotsRoot(dataDir))
	}
	const quarantine = join(quarantineRoot, `operation-${operation.operationId}-${randomUUID()}`)
	await ensurePrivateDirectory(quarantineRoot)
	await ensurePrivateDirectory(quarantine)
	await durableRename(entryDir, join(quarantine, "operation"))
}

const hasPins = async (dataDir: string, checkpointId: CheckpointId): Promise<boolean> => {
	const path = join(checkpointPinsRoot(dataDir), checkpointId)
	try {
		await assertNoSymlink(checkpointRoot(dataDir), checkpointPinsRoot(dataDir))
		await assertNoSymlink(checkpointPinsRoot(dataDir), path)
		await assertRealDirectory(path, "checkpoint pin reservation")
		return (await readdir(path)).length > 0
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
}

export interface CheckpointPin {
	readonly formatVersion: 1
	readonly pinId: string
	readonly checkpointId: string
	readonly purpose: string
	readonly createdAt: string
}

/** Derive the exact pin-file path from a data dir, checkpoint id, and pin id. */
export const pinFilePath = (dataDir: string, checkpointId: string, pinId: string): string =>
	join(checkpointPinsRoot(dataDir), checkpointId, `${validateId(pinId, "pin")}.json`)

const PIN_PURPOSE = /^[A-Za-z0-9 _./:-]{0,128}$/

/**
 * Acquire a persistent pin on a checkpoint so retention cannot delete its
 * snapshot while the pin is held. The pin record is durably written under
 * `backups/pins/<checkpoint-id>/<pin-id>.json`; `retireCheckpointIfEligible`
 * already honors a non-empty pin directory. Callers that need pin acquisition
 * to race neither GC nor a concurrent checkpoint operation should hold the
 * maintenance lock (see {@link withMaintenanceLock}) while resolving and
 * pinning. A stale pin over-retains data rather than risking deletion.
 */
export const acquireCheckpointPin = async (
	dataDir: string,
	checkpointId: string,
	purpose = "archive",
	pinId: string = randomUUID(),
): Promise<string> => {
	const validatedCheckpointId = validateId(checkpointId, "checkpoint")
	// A pin on a checkpoint that does not resolve cannot protect anything; force
	// the caller to pin real, validated state.
	await resolveCheckpoint(dataDir, validateCheckpointId(validatedCheckpointId))
	return writeCheckpointPin(dataDir, validatedCheckpointId, purpose, pinId)
}

const writeCheckpointPin = async (
	dataDir: string,
	checkpointId: string,
	purpose: string,
	pinId: string,
): Promise<string> => {
	const validatedCheckpointId = validateId(checkpointId, "checkpoint")
	if (!PIN_PURPOSE.test(purpose)) throw new Error(`invalid checkpoint pin purpose: ${purpose}`)
	const validatedPinId = validateId(pinId, "pin")
	const pinsRoot = checkpointPinsRoot(dataDir)
	const pinDir = join(pinsRoot, validatedCheckpointId)
	await ensurePrivateDirectory(pinsRoot)
	await assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
	await ensurePrivateDirectory(pinDir)
	await assertNoSymlink(pinsRoot, pinDir)
	const path = pinFilePath(dataDir, validatedCheckpointId, validatedPinId)
	// A deterministic caller-supplied pinId (archive journal) must target an
	// unused path so post-crash ownership is unambiguous: the journal records
	// this exact pinId before acquisition, and reconciliation releases exactly it.
	if (existsSync(path)) {
		throw new Error(`checkpoint pin already exists; refusing to overwrite: ${path}`)
	}
	const pin: CheckpointPin = {
		formatVersion: 1,
		pinId: validatedPinId,
		checkpointId: validatedCheckpointId,
		purpose,
		createdAt: new Date().toISOString(),
	}
	await durableJson(path, pin)
	return path
}

/**
 * Validate one exact pin record without removing it. This is shared by session
 * consumers and pin release so a same-path regular-file substitution cannot be
 * mistaken for a live pin.
 */
export const assertCheckpointPinIdentity = async (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Promise<CheckpointPin> => {
	const validatedCheckpointId = validateId(checkpointId, "checkpoint")
	const pinsRoot = checkpointPinsRoot(dataDir)
	const pinDir = join(pinsRoot, validatedCheckpointId)
	// The pin file must live directly under the named checkpoint's pin dir.
	const resolvedPinPath = resolve(pinPath)
	if (Str.startsWith(`..${sep}`)(relative(pinDir, resolvedPinPath))) {
		throw new Error(`pin path escapes checkpoint pin directory: ${pinPath}`)
	}
	if (!Str.endsWith(".json")(resolvedPinPath) || dirname(resolvedPinPath) !== resolve(pinDir)) {
		throw new Error(`pin path is not a direct child of the checkpoint pin directory: ${pinPath}`)
	}
	const baseName = basename(resolvedPinPath, ".json")
	await assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
	await assertNoSymlink(pinsRoot, pinDir)
	if (!existsSync(resolvedPinPath)) {
		throw new Error(`checkpoint pin not found (already released?): ${pinPath}`)
	}
	await assertNoSymlink(pinDir, resolvedPinPath)
	await assertRealFile(resolvedPinPath, "checkpoint pin")
	const parsed = decodeJsonSync(await readFile(resolvedPinPath, "utf8"))
	const expectedKeys = new Set(["formatVersion", "pinId", "checkpointId", "purpose", "createdAt"])
	if (
		!isRecord(parsed) ||
		Arr.some(Rec.keys(parsed), (key) => !expectedKeys.has(key)) ||
		Arr.some([...expectedKeys], (key) => !(key in parsed)) ||
		parsed.formatVersion !== 1 ||
		validateId(requiredString(parsed, "pinId"), "pin") !== baseName ||
		validateId(requiredString(parsed, "checkpointId"), "checkpoint") !== validatedCheckpointId ||
		(expectedPurpose !== undefined && requiredString(parsed, "purpose") !== expectedPurpose) ||
		!PIN_PURPOSE.test(requiredString(parsed, "purpose")) ||
		!Number.isFinite(Date.parse(requiredString(parsed, "createdAt")))
	) {
		throw new Error(`checkpoint pin identity mismatch: ${pinPath}`)
	}
	// SAFETY: the complete pin key set, identifiers, purpose, version, and timestamp were validated above.
	return parsed as unknown as CheckpointPin
}

/**
 * Release a pin acquired by {@link acquireCheckpointPin}. Only the exact owned
 * pin record at `pinPath` is removed. If the path is absent, belongs to a
 * different checkpoint, or does not match the recorded pin identity, nothing is
 * deleted and the call fails closed — over-retention is always preferred.
 */
export const releaseCheckpointPin = async (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Promise<void> => {
	await assertCheckpointPinIdentity(dataDir, checkpointId, pinPath, expectedPurpose)
	const resolvedPinPath = resolve(pinPath)
	await durableRemove(resolvedPinPath)
}

/**
 * Run `fn` while holding the sibling maintenance lock so checkpoint creation,
 * restore, reset, and archive operations cannot overlap. A live owner is busy;
 * an unprovable owner fails closed; a provably dead owner is reconciled by
 * exact operation identity (see {@link acquireMaintenance}). PID age alone never
 * authorizes deletion. The lock is released when `fn` settles.
 */
export const withMaintenanceLock = async <A>(
	dataDir: string,
	operationId: string,
	fn: () => A | Promise<A>,
	options: { readonly heartbeatMs?: number } = {},
): Promise<A> => {
	const release = await acquireMaintenance(dataDir, validateOperationId(operationId), options.heartbeatMs)
	try {
		return await fn()
	} finally {
		await release()
	}
}

/** {@link withMaintenanceLock} for Effect work: the lock is released however `effect` ends. */
export const withMaintenanceLockEffect = <A, E, R>(
	dataDir: string,
	operationId: string,
	effect: Effect.Effect<A, E, R>,
	options: { readonly heartbeatMs?: number } = {},
): Effect.Effect<A, E | StoreSyscallError, R> =>
	Effect.acquireUseRelease(
		Effect.try({ try: () => validateOperationId(operationId), catch: syscallError }).pipe(
			Effect.flatMap((id) =>
				Effect.tryPromise({
					try: () => acquireMaintenance(dataDir, id, options.heartbeatMs),
					catch: syscallError,
				}),
			),
		),
		() => effect,
		(release) => Effect.tryPromise({ try: release, catch: syscallError }),
	)

/**
 * The Effect boundary for promise-land work that takes the maintenance lock
 * INTERNALLY — archive create/gc/reconcile/catalog, retention, and local-store
 * migrations. Use it instead of a bare `Effect.tryPromise` at every such call.
 *
 * `Effect.tryPromise` is interruptible, and interruption ABANDONS the promise:
 * the runtime marks the async resumed, aborts its signal and unwinds the fiber
 * without waiting (see `callbackOptions` in effect's internal/effect.ts). Under
 * `BunRuntime.runMain` a Ctrl-C therefore tore the process down while
 * `withMaintenanceLock` was still mid-operation, so its `finally` never ran and
 * `<dataDir>.maintenance.lock` survived with a plausible owner record. The next
 * run only recovered because {@link acquireMaintenance} quarantines a provably
 * dead PID — recovery by luck, one PID reuse away from a hard failure.
 *
 * `Effect.uninterruptible` fixes it without touching those modules: an interrupt
 * arriving here is recorded on the fiber and NOT delivered, the fiber stays
 * parked until the promise settles, the lock's `finally` releases, and the
 * recorded interrupt fires as soon as interruptibility is restored. The work was
 * never abortable — the promise ran to completion either way. All this changes
 * is that Effect now waits for it instead of walking away mid-write.
 *
 * The cost is deliberate: Ctrl-C during a long operation is honoured when that
 * operation finishes, not immediately. That is the correct trade for the only
 * writer of a lock the next process must trust. A caller who truly cannot wait
 * still has SIGKILL, which is the crash case the on-disk journals already
 * reconcile. To make Ctrl-C prompt again, the promise bodies below would have to
 * observe the `AbortSignal` that `try` already receives — until they do, an
 * interruptible boundary would only delete the lock out from under work that
 * keeps running.
 */
export const maintenanceOperation = <A, E>(options: {
	readonly operation: string
	readonly try: () => Promise<A>
	readonly catch: (error: unknown) => E
	/** A refusal the caller reports to the user: it leaves the span as a value, so the span closes `Ok`. */
	readonly expected?: (error: E) => boolean
}): Effect.Effect<A, E> =>
	maintenanceEffect({
		operation: options.operation,
		effect: Effect.tryPromise({ try: options.try, catch: options.catch }),
		expected: options.expected,
	})

/** {@link maintenanceOperation} for work that is already an Effect: it runs to completion once started. */
export const maintenanceEffect = <A, E>(options: {
	readonly operation: string
	readonly effect: Effect.Effect<A, E>
	/** A refusal the caller reports to the user: it leaves the span as a value, so the span closes `Ok`. */
	readonly expected?: ((error: E) => boolean) | undefined
}): Effect.Effect<A, E> =>
	options.effect.pipe(
		Effect.uninterruptible,
		Effect.map((value) => ({ ok: true as const, value })),
		Effect.catchIf(
			(error) => options.expected?.(error) === true,
			(error) => Effect.succeed({ ok: false as const, error }),
		),
		Effect.withSpan("CheckpointService.maintenanceOperation", {
			attributes: { "maple.checkpoint.maintenance_operation": options.operation },
		}),
		Effect.flatMap((outcome) =>
			outcome.ok ? Effect.succeed(outcome.value) : Effect.fail(outcome.error),
		),
	)

export const retireCheckpointIfEligible = async (
	dataDir: string,
	checkpointId: CheckpointId | null,
	state: CheckpointState,
	retirementId: CheckpointOperationId = newCheckpointOperationId(),
	faults: DurabilityFaults = {},
): Promise<string | null> => {
	if (!checkpointId || state.current === checkpointId || state.previous === checkpointId) return null
	if (await hasPins(dataDir, checkpointId)) return null
	const retirementRoot = checkpointRetiringRoot(dataDir)
	const retirement = join(retirementRoot, `retirement-${retirementId}`)
	const retirementIntent = join(retirement, "intent.json")
	const retirementComplete = join(retirement, "complete.json")
	const retiredSnapshot = join(retirement, checkpointId)
	if (existsSync(checkpointRetiringRoot(dataDir))) {
		await assertNoSymlink(checkpointRoot(dataDir), retirementRoot)
		await assertRealDirectory(retirementRoot, "checkpoint retirement root")
	}
	if (!existsSync(retirement)) {
		await resolveCheckpoint(dataDir, checkpointId, state, "registry")
		await ensurePrivateDirectory(retirement)
		await durableJson(retirementIntent, {
			formatVersion: 1,
			retirementId,
			checkpointId,
			stateRevision: state.revision,
		})
		await faults.afterRetirementIntent?.(retirement)
	} else {
		await assertNoSymlink(retirementRoot, retirement)
		await assertRealDirectory(retirement, "checkpoint retirement")
		await assertNoSymlink(retirement, retirementIntent)
		await assertRealFile(retirementIntent, "checkpoint retirement intent")
		const parsed = Schema.decodeUnknownSync(RetirementRecordSchema)(
			decodeJsonSync(await readFile(retirementIntent, "utf8")),
		)
		if (
			parsed.retirementId !== retirementId ||
			parsed.checkpointId !== checkpointId ||
			parsed.stateRevision !== state.revision
		) {
			throw new Error(`checkpoint retirement identity mismatch: ${retirement}`)
		}
	}
	if (existsSync(retirementComplete)) {
		await assertNoSymlink(retirement, retirementComplete)
		await assertRealFile(retirementComplete, "checkpoint retirement completion")
		const complete = Schema.decodeUnknownSync(RetirementRecordSchema)(
			decodeJsonSync(await readFile(retirementComplete, "utf8")),
		)
		if (
			complete.retirementId !== retirementId ||
			complete.checkpointId !== checkpointId ||
			complete.stateRevision !== state.revision
		) {
			throw new Error(`checkpoint retirement completion identity mismatch: ${retirement}`)
		}
		if (existsSync(checkpointSnapshotDir(dataDir, checkpointId)) || existsSync(retiredSnapshot)) {
			throw new Error("completed checkpoint retirement still has snapshot data")
		}
		return retirement
	}
	const source = checkpointSnapshotDir(dataDir, checkpointId)
	const sourceExists = existsSync(source)
	const retiredExists = existsSync(retiredSnapshot)
	if (sourceExists && retiredExists) {
		throw new Error("checkpoint retirement has both source and retired snapshots")
	}
	if (sourceExists) {
		await assertNoSymlink(checkpointSnapshotsRoot(dataDir), source)
		await durableRename(source, retiredSnapshot, faults)
		await faults.afterRetirementRename?.(retirement)
	}
	if (existsSync(retiredSnapshot)) {
		await rm(retiredSnapshot, { recursive: true })
		await syncDirectory(retirement)
		await faults.afterRetiredSnapshotRemoval?.(retirement)
	}
	await durableJson(retirementComplete, {
		formatVersion: 1,
		retirementId,
		checkpointId,
		stateRevision: state.revision,
	})
	await faults.afterRetirementComplete?.(retirement)
	return retirement
}

const removeCompletedRetirement = async (
	retirement: string | null,
	faults: DurabilityFaults = {},
): Promise<void> => {
	if (!retirement || !existsSync(retirement)) return
	const intent = join(retirement, "intent.json")
	const complete = join(retirement, "complete.json")
	await assertNoSymlink(dirname(retirement), retirement)
	await assertRealDirectory(retirement, "checkpoint retirement")
	const entries = (await readdir(retirement)).sort()
	if (entries.length !== 2 || entries[0] !== "complete.json" || entries[1] !== "intent.json") {
		throw new Error(`completed checkpoint retirement contains unexpected state: ${retirement}`)
	}
	await assertNoSymlink(retirement, intent)
	await assertNoSymlink(retirement, complete)
	await assertRealFile(intent, "checkpoint retirement intent")
	await assertRealFile(complete, "checkpoint retirement completion")
	const intentValue = Schema.decodeUnknownSync(RetirementRecordSchema)(
		decodeJsonSync(await readFile(intent, "utf8")),
	)
	const completeValue = Schema.decodeUnknownSync(RetirementRecordSchema)(
		decodeJsonSync(await readFile(complete, "utf8")),
	)
	if (encodeJson(intentValue) !== encodeJson(completeValue)) {
		throw new Error(`checkpoint retirement records do not match: ${retirement}`)
	}
	const cleanup = `${retirement}.cleanup-${randomUUID()}`
	await durableRename(retirement, cleanup, faults)
	await faults.afterRetirementCleanupRename?.(cleanup)
	await rm(cleanup, { recursive: true })
	await syncDirectory(dirname(cleanup))
	await faults.afterRetirementCleanupRemoval?.(cleanup)
}

const VALIDATION_SCRATCH_ENTRY =
	/^maple-checkpoint-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SWEEP_ENTRY_PREFIX = "sweep-"

/** Remove restores a killed validation left behind. Only the random
 * `maple-checkpoint-<uuid>` names `withRestoredCheckpoint` allocates here are
 * touched; the caller holds the maintenance lock, so none is in use. */
const clearValidationScratch = async (dataDir: string): Promise<void> => {
	const root = checkpointValidationScratchRoot(dataDir)
	if (!existsSync(root)) return
	await assertRealDirectory(root, "checkpoint validation scratch root")
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !VALIDATION_SCRATCH_ENTRY.test(entry.name)) continue
		await rm(join(root, entry.name), { recursive: true })
	}
	await syncDirectory(root)
}

const unreferencedCheckpointIds = async (
	dataDir: string,
	state: CheckpointState,
): Promise<ReadonlyArray<CheckpointId>> => {
	const root = checkpointSnapshotsRoot(dataDir)
	if (!existsSync(root)) return []
	const ids: CheckpointId[] = []
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !CHECKPOINT_ID.test(entry.name)) continue
		const checkpointId = validateCheckpointId(entry.name)
		if (checkpointId === state.current || checkpointId === state.previous) continue
		if (await hasPins(dataDir, checkpointId)) continue
		ids.push(checkpointId)
	}
	return ids
}

/** Retire one unreferenced, unpinned snapshot. The rename into `retiring/` is
 * the commit point: a `sweep-*` entry is owned by construction and any left by
 * a crash is removed by the next sweep. */
const retireUnreferencedCheckpoint = async (
	dataDir: string,
	checkpointId: CheckpointId,
	state: CheckpointState,
): Promise<void> => {
	if (checkpointId === state.current || checkpointId === state.previous) return
	if (await hasPins(dataDir, checkpointId)) return
	// Only a snapshot with a sound manifest is proven to be a finished checkpoint.
	const resolved = await resolveCheckpointById(dataDir, checkpointId, "registry")
	const retiringRoot = checkpointRetiringRoot(dataDir)
	await ensurePrivateDirectory(retiringRoot)
	await assertNoSymlink(checkpointRoot(dataDir), retiringRoot)
	const retired = join(retiringRoot, `${SWEEP_ENTRY_PREFIX}${checkpointId}-${randomUUID()}`)
	await durableRename(resolved.snapshotDir, retired)
	await rm(retired, { recursive: true })
	await syncDirectory(retiringRoot)
}

const removeSweepDebris = async (dataDir: string): Promise<void> => {
	const retiringRoot = checkpointRetiringRoot(dataDir)
	if (!existsSync(retiringRoot)) return
	await assertRealDirectory(retiringRoot, "checkpoint retirement root")
	for (const entry of await readdir(retiringRoot, { withFileTypes: true })) {
		if (!entry.isDirectory() || !Str.startsWith(SWEEP_ENTRY_PREFIX)(entry.name)) continue
		await rm(join(retiringRoot, entry.name), { recursive: true })
	}
	await syncDirectory(retiringRoot)
}

/**
 * Retire every snapshot that neither `current`, `previous` nor a pin holds. A
 * pinned checkpoint that rotated out used to be skipped once and then kept
 * forever; releasing its pin now lets the next refresh reclaim it. Best effort:
 * the new checkpoint is already published, and a snapshot that cannot be
 * proven sound is kept.
 */
export const sweepUnreferencedCheckpoints = (
	dataDir: string,
	state: CheckpointState,
): Effect.Effect<ReadonlyArray<CheckpointId>> =>
	Effect.gen(function* () {
		yield* Effect.tryPromise({ try: () => removeSweepDebris(dataDir), catch: checkpointFileError }).pipe(
			Effect.ignore,
		)
		const candidates = yield* Effect.tryPromise({
			try: () => unreferencedCheckpointIds(dataDir, state),
			catch: checkpointFileError,
		}).pipe(Effect.orElseSucceed((): ReadonlyArray<CheckpointId> => []))
		const outcomes = yield* Effect.forEach(candidates, (checkpointId) =>
			Effect.tryPromise({
				try: () => retireUnreferencedCheckpoint(dataDir, checkpointId, state),
				catch: checkpointFileError,
			}).pipe(
				Effect.option,
				Effect.map((outcome) =>
					Option.isSome(outcome) && !existsSync(checkpointSnapshotDir(dataDir, checkpointId))
						? Option.some(checkpointId)
						: Option.none(),
				),
			),
		)
		const retired = Arr.getSomes(outcomes)
		yield* Effect.annotateCurrentSpan("maple.checkpoint.swept", retired.length)
		return retired
	}).pipe(Effect.withSpan("CheckpointService.sweep"))

/** Purpose of the pins a reset or wipe places on every checkpoint it keeps. */
export const RESET_PRESERVED_PIN_PURPOSE = "reset-preserved"

/**
 * Pin every sound snapshot before the live store is cleared. The refresh loop
 * starts right after a reset, and without this the first two near-empty
 * checkpoints rotated the pre-reset ones out within an hour. Only an explicit
 * `maple schema gc --release-preserved --apply` removes these pins.
 */
const preserveCheckpointsAcrossReset = (
	dataDir: string,
	operationId: CheckpointOperationId,
): Effect.Effect<ReadonlyArray<CheckpointId>, CheckpointFileError> =>
	Effect.gen(function* () {
		// A registry this build cannot read cannot rotate either: every later
		// checkpoint refuses it. It needs no pin and must not block the reset.
		const state = yield* Effect.tryPromise({
			try: () => readStateFileOptional(dataDir),
			catch: checkpointFileError,
		}).pipe(Effect.orElseSucceed(() => null))
		if (state === null) return []
		const candidates = yield* Effect.tryPromise({
			try: () => snapshotIds(dataDir),
			catch: checkpointFileError,
		})
		const preserved = yield* Effect.forEach(candidates, (checkpointId) =>
			Effect.gen(function* () {
				const resolved = yield* Effect.tryPromise({
					try: () => resolveCheckpointById(dataDir, checkpointId, "registry"),
					catch: checkpointFileError,
				}).pipe(Effect.option)
				if (Option.isNone(resolved)) return Option.none<CheckpointId>()
				// A failed pin write fails the reset: clearing the store while a kept
				// checkpoint stays retirable would break the promise the reset makes.
				yield* Effect.tryPromise({
					try: () =>
						writeCheckpointPin(
							dataDir,
							checkpointId,
							`${RESET_PRESERVED_PIN_PURPOSE}:${operationId}`,
							randomUUID(),
						),
					catch: checkpointFileError,
				})
				return Option.some(checkpointId)
			}),
		)
		return Arr.getSomes(preserved)
	})

const snapshotIds = async (dataDir: string): Promise<ReadonlyArray<CheckpointId>> => {
	const root = checkpointSnapshotsRoot(dataDir)
	if (!existsSync(root)) return []
	await assertRealDirectory(root, "checkpoint snapshots")
	return Arr.map(
		Arr.filter(
			await readdir(root, { withFileTypes: true }),
			(entry) => entry.isDirectory() && CHECKPOINT_ID.test(entry.name),
		),
		(entry) => validateCheckpointId(entry.name),
	)
}

export interface PreservedCheckpointPin {
	readonly checkpointId: CheckpointId
	readonly pinPath: string
	readonly purpose: string
	readonly createdAt: string
	readonly snapshotExists: boolean
}

/** Every reset-preservation pin, whether or not its snapshot still exists. */
export const listPreservedCheckpointPins = async (
	dataDir: string,
): Promise<ReadonlyArray<PreservedCheckpointPin>> => {
	const pinsRoot = checkpointPinsRoot(dataDir)
	if (!existsSync(pinsRoot)) return []
	await assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
	await assertRealDirectory(pinsRoot, "checkpoint pins")
	const pins: PreservedCheckpointPin[] = []
	for (const dir of await readdir(pinsRoot, { withFileTypes: true })) {
		if (!dir.isDirectory() || !CHECKPOINT_ID.test(dir.name)) continue
		const checkpointId = validateCheckpointId(dir.name)
		for (const file of await readdir(join(pinsRoot, dir.name), { withFileTypes: true })) {
			if (!file.isFile() || !Str.endsWith(".json")(file.name)) continue
			const pinPath = join(pinsRoot, dir.name, file.name)
			const pin = await assertCheckpointPinIdentity(dataDir, checkpointId, pinPath)
			if (!Str.startsWith(`${RESET_PRESERVED_PIN_PURPOSE}:`)(pin.purpose)) continue
			pins.push({
				checkpointId,
				pinPath,
				purpose: pin.purpose,
				createdAt: pin.createdAt,
				snapshotExists: existsSync(checkpointSnapshotDir(dataDir, checkpointId)),
			})
		}
	}
	return pins
}

/** Release every reset-preservation pin, then let the sweep retire whatever is
 * no longer `current` or `previous`. Explicit only (`schema gc`). */
export const releasePreservedCheckpoints = (
	dataDir: string,
): Effect.Effect<
	{ readonly released: ReadonlyArray<CheckpointId>; readonly retired: ReadonlyArray<CheckpointId> },
	CheckpointRetainedError
> => {
	const operationId = newCheckpointOperationId()
	const retainedError = (error: unknown): CheckpointRetainedError =>
		new CheckpointRetainedError({
			dataDir: resolve(dataDir),
			message: `could not release preserved checkpoints: ${errorMessage(error)}`,
			cause: errorCause(error),
		})
	return withMaintenance(dataDir, operationId, retainedError, () =>
		Effect.gen(function* () {
			const pins = yield* Effect.tryPromise({
				try: () => listPreservedCheckpointPins(dataDir),
				catch: retainedError,
			})
			yield* Effect.forEach(
				pins,
				(pin) =>
					Effect.tryPromise({
						try: () => releaseCheckpointPin(dataDir, pin.checkpointId, pin.pinPath, pin.purpose),
						catch: retainedError,
					}),
				{ discard: true },
			)
			const state = yield* Effect.tryPromise({
				try: () => readStateFileOptional(dataDir),
				catch: retainedError,
			})
			const retired = state === null ? [] : yield* sweepUnreferencedCheckpoints(dataDir, state)
			return { released: [...new Set(Arr.map(pins, (pin) => pin.checkpointId))], retired }
		}),
	)
}

const CheckpointFailuresSchema = Schema.Struct({
	formatVersion: Schema.Literal(1),
	consecutiveFailures: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
	lastFailureAt: IsoDateTime,
	lastError: Schema.String,
})

type CheckpointFailures = typeof CheckpointFailuresSchema.Type

const readCheckpointFailures = (dataDir: string): Effect.Effect<CheckpointFailures | null> =>
	Effect.tryPromise({
		try: async () =>
			existsSync(checkpointFailuresPath(dataDir))
				? decodeJsonSync(await readFile(checkpointFailuresPath(dataDir), "utf8"))
				: null,
		catch: checkpointFileError,
	}).pipe(
		Effect.flatMap((raw) =>
			raw === null ? Effect.succeed(null) : Schema.decodeUnknownEffect(CheckpointFailuresSchema)(raw),
		),
		Effect.orElseSucceed(() => null),
	)

const recordCheckpointFailure = (dataDir: string, message: string): Effect.Effect<void> =>
	Effect.flatMap(Effect.all([readCheckpointFailures(dataDir), DateTime.now]), ([previous, now]) =>
		Effect.tryPromise({
			try: () =>
				durableJson(checkpointFailuresPath(dataDir), {
					formatVersion: 1,
					consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
					lastFailureAt: DateTime.formatIso(now),
					lastError: Str.slice(0, 2048)(message),
				} satisfies CheckpointFailures),
			catch: checkpointFileError,
		}),
	).pipe(Effect.ignore)

const clearCheckpointFailures = (dataDir: string): Effect.Effect<void> =>
	Effect.tryPromise({
		try: async () => {
			if (existsSync(checkpointFailuresPath(dataDir)))
				await durableRemove(checkpointFailuresPath(dataDir))
		},
		catch: checkpointFileError,
	}).pipe(Effect.ignore)

export interface CheckpointRefreshBackoff {
	readonly delay: Duration.Duration
	readonly consecutiveFailures: number
	readonly lastError: string | null
}

const MAX_REFRESH_BACKOFF = Duration.hours(4)

/**
 * How long the refresh loop should wait before its next attempt: the interval
 * after a success, doubling per consecutive failure, capped at the larger of
 * the interval and four hours. A success anywhere (`maple checkpoint` by hand
 * included) resets it.
 */
export const checkpointRefreshBackoff = (
	dataDir: string,
	interval: Duration.Duration,
): Effect.Effect<CheckpointRefreshBackoff> =>
	Effect.map(readCheckpointFailures(dataDir), (failures) => {
		const consecutiveFailures = failures?.consecutiveFailures ?? 0
		const base = Duration.toMillis(interval)
		const cap = Math.max(base, Duration.toMillis(MAX_REFRESH_BACKOFF))
		const delay =
			consecutiveFailures === 0 ? base : Math.min(base * 2 ** Math.min(consecutiveFailures, 20), cap)
		return {
			delay: Duration.millis(delay),
			consecutiveFailures,
			lastError: failures?.lastError ?? null,
		}
	})

/** The line the refresh loop prints after a failure, or null when healthy. */
export const formatCheckpointRefreshBackoff = (
	backoff: CheckpointRefreshBackoff,
	retryCommand = "maple checkpoint",
): string | null =>
	backoff.consecutiveFailures === 0
		? null
		: `checkpoint refresh failed ${backoff.consecutiveFailures} time(s) in a row` +
			(backoff.lastError === null
				? ""
				: ` (last: ${Str.slice(0, 200)(Str.split("\n")(backoff.lastError)[0])})`) +
			`; next attempt in ${Duration.format(backoff.delay)}. Run \`${retryCommand}\` to retry now.`

const createCheckpointTraced = Effect.fn("CheckpointService.create")(function* (options: CheckpointOptions) {
	const operationId = newCheckpointOperationId()
	const checkpointId = newCheckpointId()
	const createError =
		(stage: CheckpointCreateStage) =>
		(error: unknown): CheckpointCreateError =>
			new CheckpointCreateError({
				dataDir: resolve(options.dataDir),
				operationId,
				checkpointId,
				stage,
				message: errorMessage(error),
				cause: errorCause(error),
			})
	yield* Effect.annotateCurrentSpan({
		"maple.checkpoint.operation_id": operationId,
		"maple.checkpoint.id": checkpointId,
	})
	// Settled into a value rather than left in the failure channel: `Effect.fn`
	// derives this span's status from that channel, and a refused precondition
	// must not close `CheckpointService.create` as `Error`. `createCheckpoint`
	// below re-raises it once the span has closed, so callers still see a failure.
	// Another checkpoint or restore holding the store is a refusal to retry later, not a failure.
	const lockError = (error: unknown): CheckpointCreateError | CheckpointPreconditionError =>
		isMaintenanceLockBusy(error)
			? new CheckpointPreconditionError({ dataDir: resolve(options.dataDir), message: error.message })
			: createError("lock")(error)
	return yield* withMaintenance(options.dataDir, operationId, lockError, () =>
		Effect.gen(function* () {
			const prepared = yield* Effect.tryPromise({
				try: async () => {
					assertCheckpointRootSafe(options.dataDir)
					await assertCheckpointInfrastructureSafe(options.dataDir)
					assertNoLegacyLayout(options.dataDir)
					await reconcileCheckpointOperations(options.dataDir, options.faults)
					await clearValidationScratch(options.dataDir)
					const oldState = await readStateFileOptional(options.dataDir)
					if (!oldState && (await checkpointLikePaths(options.dataDir)).length > 0) {
						throw new Error(
							"checkpoint state is missing while checkpoint data exists; refusing to infer selection",
						)
					}
					// The registry has to be sound before it gains an entry, but neither
					// existing checkpoint has to be restorable by this build: the new
					// one supersedes `current`, and `previous` is about to be retired.
					if (oldState) {
						await resolveCheckpoint(options.dataDir, oldState.current, oldState, "registry")
						if (oldState.previous) {
							await resolveCheckpoint(options.dataDir, oldState.previous, oldState, "registry")
						}
					}
					for (const path of [
						checkpointRoot(options.dataDir),
						checkpointSnapshotsRoot(options.dataDir),
						checkpointOperationsRoot(options.dataDir),
						checkpointPinsRoot(options.dataDir),
						checkpointQuarantineRoot(options.dataDir),
						checkpointRetiringRoot(options.dataDir),
					]) {
						await ensurePrivateDirectory(path)
					}
					// @effect-diagnostics-next-line globalDateInEffect:off -- stamped inside an async durable write, not an Effect
					const startedAt = new Date().toISOString()
					let operation: CheckpointOperation = {
						formatVersion: 1,
						operationId,
						checkpointId,
						baseRevision: oldState?.revision ?? null,
						baseCurrent: oldState?.current ?? null,
						basePrevious: oldState?.previous ?? null,
						phase: "intent",
						startedAt,
					}
					await writeOperation(options.dataDir, operation, options.faults)
					const snapshot = checkpointSnapshotDir(options.dataDir, checkpointId)
					await assertNoSymlink(checkpointSnapshotsRoot(options.dataDir), snapshot)
					await mkdir(snapshot, { mode: 0o700 })
					return { oldState, operation, snapshot, startedAt }
				},
				catch: createError("prepare"),
			})
			yield* postCheckpointBackup(options.host, options.port, options.dataDir, checkpointId).pipe(
				Effect.mapError((error) =>
					isMissingBackupConfigurationError(error)
						? // `maple start` generates a backups-enabled config when
							// `--chdb-config-file` is absent, so reaching this means the
							// server was started with a custom config carrying no
							// `<backups>` stanza — or with a build predating that default.
							// An unmet precondition, not a failure: see
							// `CheckpointPreconditionError`.
							new CheckpointPreconditionError({
								dataDir: resolve(options.dataDir),
								message: MISSING_BACKUPS_CONFIG_MESSAGE,
							})
						: createError("backup")(error),
				),
			)
			const controlPath = eventingControlSnapshotPath(options.dataDir, checkpointId)
			yield* Effect.tryPromise({
				try: async () => {
					await syncTree(snapshotBackupDir(options.dataDir, checkpointId))
					await assertNoSymlink(checkpointSnapshotsRoot(options.dataDir), controlPath)
					await assertRealFile(controlPath, "checkpoint eventing control snapshot")
				},
				catch: createError("sync"),
			})
			const controlValidation = yield* validateControlSnapshot(controlPath).pipe(
				Effect.mapError(createError("control")),
			)
			const created = yield* Effect.tryPromise({
				try: async () => {
					const { oldState, snapshot, startedAt } = prepared
					let { operation } = prepared
					operation = { ...operation, phase: "backup-complete" }
					await writeOperation(options.dataDir, operation, options.faults)
					const provisionalManifest: CheckpointManifest = {
						formatVersion: MANIFEST_FORMAT_VERSION,
						checkpointId,
						operationId,
						mapleVersion: MAPLE_VERSION,
						chdbVersion: CHDB_VERSION,
						schemaFingerprint: SCHEMA_FINGERPRINT,
						createdAt: startedAt,
						sourceDataDir: resolve(options.dataDir),
						backupRelativePath: snapshotBackupRelativePath(checkpointId),
						backupBytes: await dirSize(snapshotBackupDir(options.dataDir, checkpointId)),
						controlRelativePath: snapshotControlRelativePath(checkpointId),
						controlBytes: (await stat(controlPath)).size,
						controlSha256: await sha256File(controlPath),
						controlValidation,
						validation: {
							validatedAt: startedAt,
							traces: 0,
							logs: 0,
							metricsSum: 0,
							metricsGauge: 0,
							metricsHistogram: 0,
							metricsExponentialHistogram: 0,
							materializedViews: 0,
						},
					}
					const provisional: ResolvedCheckpoint = {
						checkpointId,
						dataDir: resolve(options.dataDir),
						snapshotDir: snapshot,
						backupDir: snapshotBackupDir(options.dataDir, checkpointId),
						backupSqlPath: snapshotBackupSqlPath(checkpointId),
						manifest: provisionalManifest,
					}
					const validation = await withRestoredCheckpoint(
						provisional,
						{ scratchRoot: checkpointValidationScratchRoot(options.dataDir), cleanup: "always" },
						(restored) => {
							// Restore also demands a reopen in a fresh process (chDB reloads
							// persisted metadata only at process start); hold creation to the
							// same bar so no published checkpoint fails it later.
							restored.db.close()
							return validateRestoredDatabaseInFreshProcess(
								restored.scratchDataDir,
								restored.validation,
							)
						},
					)
					const scratchRoot = checkpointValidationScratchRoot(options.dataDir)
					if (existsSync(scratchRoot) && (await readdir(scratchRoot)).length === 0)
						await rmdir(scratchRoot)
					const manifest: CheckpointManifest = { ...provisionalManifest, validation }
					await durableJson(
						snapshotManifestPath(options.dataDir, checkpointId),
						manifest,
						options.faults,
					)
					await syncDirectory(snapshot)
					operation = { ...operation, phase: "manifest-complete" }
					await writeOperation(options.dataDir, operation, options.faults)
					const state: CheckpointState = {
						formatVersion: 1,
						revision: operationId,
						current: checkpointId,
						previous: oldState?.current ?? null,
						// @effect-diagnostics-next-line globalDateInEffect:off -- stamped inside an async durable write, not an Effect
						committedAt: new Date().toISOString(),
					}
					await durableJson(checkpointStatePath(options.dataDir), state, options.faults)
					operation = { ...operation, phase: "pointer-complete" }
					await writeOperation(options.dataDir, operation, options.faults)
					const retirement = await retireCheckpointIfEligible(
						options.dataDir,
						oldState?.previous ?? null,
						state,
						operationId,
						options.faults,
					)
					operation = { ...operation, phase: "retention-complete" }
					await writeOperation(options.dataDir, operation, options.faults)
					await removeCompletedRetirement(retirement, options.faults)
					await preserveCompletedOperation(
						options.dataDir,
						operationDir(options.dataDir, operationId),
						operationId,
						options.faults,
					)
					return { checkpointId, path: snapshot, state, manifest }
				},
				catch: createError("commit"),
			})
			const swept = yield* sweepUnreferencedCheckpoints(options.dataDir, created.state)
			return { ...created, swept }
		}),
	).pipe(
		Effect.tap(() => clearCheckpointFailures(options.dataDir)),
		Effect.tapError((error) =>
			error._tag === "@maple/cli/CheckpointCreateError" && error.stage !== undefined
				? Effect.annotateCurrentSpan("maple.checkpoint.stage", error.stage)
				: Effect.void,
		),
		Effect.tapError((error) => recordCheckpointFailure(options.dataDir, error.message)),
		Effect.catchTag("@maple/cli/CheckpointPreconditionError", (refusal) =>
			Effect.as(Effect.annotateCurrentSpan({ "maple.checkpoint.refused": refusal._tag }), refusal),
		),
	)
})

const isCheckpointPreconditionError = Schema.is(CheckpointPreconditionError)

/**
 * Create a checkpoint, or refuse with an expected outcome.
 *
 * The refusal travels back through the span as a value (see the note inside
 * `createCheckpointTraced`) and is turned back into a failure here, outside it —
 * so the caller's control flow is unchanged while the span stays `Ok`.
 */
export const createCheckpoint = (options: CheckpointOptions) =>
	createCheckpointTraced(options).pipe(
		// @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off -- filterOrFail's orFailWith sees the unnarrowed value, widening the error
		Effect.flatMap((outcome) =>
			isCheckpointPreconditionError(outcome) ? Effect.fail(outcome) : Effect.succeed(outcome),
		),
	)

const parseResetTransaction = (value: unknown, expectedDataDir: string): ResetTransaction => {
	const transaction = Schema.decodeUnknownSync(ResetTransactionSchema)(value)
	const { dataDir, targets } = transaction
	if (!isAbsolute(dataDir) || resolve(dataDir) !== resolve(expectedDataDir)) {
		throw new Error("reset transaction data directory does not match its configured owner")
	}
	if (
		new Set(targets).size !== targets.length ||
		Arr.join([...targets].sort(), "\0") !== Arr.join(targets, "\0")
	) {
		throw new Error("reset transaction targets must be unique and sorted")
	}
	return transaction
}

const readResetTransaction = async (dataDir: string): Promise<ResetTransaction | null> => {
	const path = resetTransactionPath(dataDir)
	try {
		await assertRealFile(path, "reset transaction")
		return parseResetTransaction(decodeJsonSync(await readFile(path, "utf8")), dataDir)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
}

const writeResetTransaction = async (dataDir: string, transaction: ResetTransaction): Promise<void> =>
	durableJson(resetTransactionPath(dataDir), transaction)

const assertResetTarget = async (path: string, target: typeof ResetTarget.Type): Promise<void> => {
	if (target === "status") {
		await assertRealFile(path, "reset target status")
	} else {
		await assertRealDirectory(path, `reset target ${target}`)
	}
}

const reconcileResetTransactionUnlocked = async (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
): Promise<boolean> => {
	let transaction = await readResetTransaction(dataDir)
	if (!transaction) return false
	if (existsSync(restoreTransactionPath(dataDir))) {
		throw new Error("reset and restore transactions both exist; refusing to choose one")
	}
	const live = resolve(dataDir)
	if (existsSync(live)) await assertRealDirectory(live, "live data directory")

	if (transaction.phase === "intent") {
		for (const target of transaction.targets) {
			const path = join(live, target)
			if (!existsSync(path)) continue
			await assertResetTarget(path, target)
			await rm(path, { recursive: target !== "status" })
			await syncDirectory(live)
			await faults.afterResetEntryRemoval?.(target)
		}
		transaction = { ...transaction, phase: "live-cleared" }
		await writeResetTransaction(dataDir, transaction)
		await faults.afterResetLiveClearedRecord?.()
	}

	if (transaction.phase === "live-cleared") {
		for (const target of transaction.targets) {
			if (existsSync(join(live, target))) {
				throw new Error(`reset transaction target reappeared before marker removal: ${target}`)
			}
		}
		const marker = storeMarkerPath(dataDir)
		if (existsSync(marker)) await durableRemove(marker)
		await faults.afterResetStoreMarkerRemoval?.()
		const openMarker = storeOpenMarkerPath(dataDir)
		if (existsSync(openMarker)) await durableRemove(openMarker)
		await faults.afterResetOpenMarkerRemoval?.()
		transaction = { ...transaction, phase: "markers-cleared" }
		await writeResetTransaction(dataDir, transaction)
		await faults.afterResetMarkersClearedRecord?.()
	}

	for (const target of transaction.targets) {
		if (existsSync(join(live, target))) {
			throw new Error(`reset transaction target reappeared after deletion: ${target}`)
		}
	}
	await durableRemove(resetTransactionPath(dataDir))
	await faults.afterResetTransactionRemoval?.()
	return true
}

const beginResetTransactionUnlocked = async (
	dataDir: string,
	operationId: CheckpointOperationId,
	faults: RestoreRecoveryFaults = {},
): Promise<void> => {
	await assertCheckpointInfrastructureSafe(dataDir)
	const live = resolve(dataDir)
	const targets: Array<typeof ResetTarget.Type> = []
	const unknown: string[] = []
	if (existsSync(live)) {
		await assertRealDirectory(live, "live data directory")
		const entries = await readdir(live, { withFileTypes: true })
		for (const entry of entries) {
			if (entry.name === "backups") continue
			if (!RESETTABLE_LIVE_ENTRIES.has(entry.name)) {
				unknown.push(join(live, entry.name))
				continue
			}
			const validType = entry.name === "status" ? entry.isFile() : entry.isDirectory()
			if (!validType || entry.isSymbolicLink()) {
				throw new Error(`reset target has an unsafe chDB entry type: ${join(live, entry.name)}`)
			}
			targets.push(Schema.decodeUnknownSync(ResetTarget)(entry.name))
		}
	}
	if (unknown.length > 0) {
		throw new Error(
			`unrecognized data-directory entries were preserved; refusing reset: ${Arr.join(unknown.sort(), ", ")}`,
		)
	}
	const transaction: ResetTransaction = {
		formatVersion: 1,
		operationId,
		dataDir: live,
		targets: targets.sort(),
		phase: "intent",
		createdAt: new Date().toISOString(),
	}
	await writeResetTransaction(dataDir, transaction)
	await faults.afterResetIntent?.()
	await reconcileResetTransactionUnlocked(dataDir, faults)
}

const parseRestoreTransaction = (value: unknown): RestoreTransaction => {
	return Schema.decodeUnknownSync(RestoreTransactionSchema)(value)
}

const readRestoreTransaction = async (dataDir: string): Promise<RestoreTransaction | null> => {
	try {
		await assertRealFile(restoreTransactionPath(dataDir), "restore transaction")
		return parseRestoreTransaction(
			decodeJsonSync(await readFile(restoreTransactionPath(dataDir), "utf8")),
		)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
}

const writeRestoreTransaction = async (dataDir: string, transaction: RestoreTransaction) =>
	durableJson(restoreTransactionPath(dataDir), transaction)

const restoreReadyPath = (dataDir: string, operationId: CheckpointOperationId): string =>
	join(restoreDataPath(dataDir, operationId), ".maple-restore-ready.json")

const readyIdentityMatches = (dataDir: string, transaction: RestoreTransaction): boolean => {
	const candidates = [
		restoreReadyPath(dataDir, transaction.operationId),
		join(resolve(dataDir), ".maple-restore-ready.json"),
	]
	for (const path of candidates) {
		if (!existsSync(path)) continue
		try {
			const info = lstatSync(path)
			if (info.isSymbolicLink() || !info.isFile()) return false
			const parsed = Schema.decodeUnknownSync(RestoreReadySchema)(
				decodeJsonSync(readFileSync(path, "utf8")),
			)
			if (
				parsed.operationId === transaction.operationId &&
				parsed.checkpointId === transaction.checkpointId
			) {
				return true
			}
		} catch {
			return false
		}
	}
	return false
}

const finalizeRestoreMarkers = async (
	dataDir: string,
	transaction: RestoreTransaction,
	faults: RestoreRecoveryFaults = {},
): Promise<RestoreTransaction> => {
	if (!readyIdentityMatches(dataDir, transaction)) {
		throw new Error("restored live store identity is missing or does not match the transaction")
	}
	await writeStoreMarkerDurable(dataDir, MAPLE_VERSION, new Date().toISOString(), SCHEMA_FINGERPRINT, {
		schemaVersion: CURRENT_LOCAL_SCHEMA.version,
		schemaDigest: CURRENT_LOCAL_SCHEMA.digest,
	})
	await faults.afterStoreMarkerWrite?.()
	await markStoreClosedDurable(dataDir)
	await faults.afterOpenMarkerRemoval?.()
	const committed: RestoreTransaction = { ...transaction, phase: "markers-committed" }
	await writeRestoreTransaction(dataDir, committed)
	await faults.afterMarkersCommittedRecord?.()
	return committed
}

const completeRestoreTransaction = async (
	dataDir: string,
	transaction: RestoreTransaction,
	faults: RestoreRecoveryFaults = {},
): Promise<void> => {
	const readyPath = join(resolve(dataDir), ".maple-restore-ready.json")
	if (existsSync(readyPath)) await durableRemove(readyPath)
	await faults.afterReadyMarkerRemoval?.()
	const root = restoreRootPath(dataDir, transaction.operationId)
	if (existsSync(root)) {
		await rm(root, { recursive: true })
		await syncDirectory(dirname(root))
	}
	await faults.afterRestoreRootRemoval?.()
	await durableRemove(restoreTransactionPath(dataDir))
}

/** Carry the registry from the quarantined old store into the restored live
 * one by rename (same parent, so same filesystem). Idempotent by topology. */
const moveRegistryIntoRestoredLive = async (dataDir: string, quarantine: string): Promise<void> => {
	const from = join(quarantine, "backups")
	const to = checkpointRoot(dataDir)
	const fromExists = existsSync(from)
	const toExists = existsSync(to)
	if (toExists && !fromExists) {
		await assertRealDirectory(to, "restored checkpoint registry")
		return
	}
	if (fromExists && toExists) {
		throw new CheckpointStateError({
			message: `checkpoint registry exists in both the old and the restored store: ${from}, ${to}`,
		})
	}
	if (!fromExists)
		throw new CheckpointStateError({ message: `the old store's checkpoint registry is missing: ${from}` })
	await assertRealDirectory(from, "quarantined checkpoint registry")
	await durableRename(from, to)
}

const reconcileRestoreTransactionUnlocked = async (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
): Promise<void> => {
	if (existsSync(resolve(dataDir))) {
		await assertRealDirectory(resolve(dataDir), "live data directory")
	}
	let transaction = await readRestoreTransaction(dataDir)
	if (!transaction) {
		const parent = dirname(resolve(dataDir))
		const prefix = `${basename(resolve(dataDir))}.restore-`
		let names: string[]
		try {
			names = await readdir(parent)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return
			throw error
		}
		const debris = Arr.map(
			Arr.filter(
				names,
				(name) =>
					(Str.startsWith(prefix)(name) && !Str.includes(".quarantine-")(name)) ||
					name === `${basename(resolve(dataDir))}.restore-transaction.json`,
			),
			(name) => join(parent, name),
		)
		if (debris.length > 0) {
			throw new Error(
				`restore-like paths exist without a valid transaction; refusing to infer ownership: ${Arr.join(debris, ", ")}`,
			)
		}
		return
	}
	const live = resolve(dataDir)
	const restoreRoot = restoreRootPath(dataDir, transaction.operationId)
	const restoreData = restoreDataPath(dataDir, transaction.operationId)
	const quarantine = restoreQuarantinePath(dataDir, transaction.operationId, transaction.quarantineId)
	const liveExists = existsSync(live)
	const restoreExists = existsSync(restoreData)
	const quarantineExists = existsSync(quarantine)
	if (liveExists) await assertRealDirectory(live, "live data directory")
	if (existsSync(restoreRoot)) await assertRealDirectory(restoreRoot, "restore root")
	if (restoreExists) await assertRealDirectory(restoreData, "restored data directory")
	if (quarantineExists) await assertRealDirectory(quarantine, "restore quarantine")

	if (transaction.phase === "intent") {
		if (!liveExists || quarantineExists) {
			throw new Error(
				`ambiguous restore intent topology; live=${liveExists} restore=${restoreExists} quarantine=${quarantineExists}`,
			)
		}
		if (existsSync(restoreRoot)) {
			await durableRename(restoreRoot, `${restoreRoot}.quarantine-${randomUUID()}`)
		}
		await durableRename(
			restoreTransactionPath(dataDir),
			`${restoreTransactionPath(dataDir)}.quarantine-${randomUUID()}`,
		)
		return
	}

	if (transaction.phase === "restore-ready" && liveExists && restoreExists && !quarantineExists) {
		if (!readyIdentityMatches(dataDir, transaction)) {
			throw new Error("restore-ready identity is missing or mismatched")
		}
		await durableRename(live, quarantine)
		await faults.afterLiveQuarantineRename?.()
		transaction = { ...transaction, phase: "old-quarantined" }
		await writeRestoreTransaction(dataDir, transaction)
		await faults.afterOldQuarantinedRecord?.()
	}

	if (
		(transaction.phase === "restore-ready" || transaction.phase === "old-quarantined") &&
		!existsSync(live) &&
		existsSync(restoreData) &&
		existsSync(quarantine)
	) {
		await durableRename(restoreData, live)
		await faults.afterRestoredLiveRename?.()
		transaction = { ...transaction, phase: "new-live" }
		await writeRestoreTransaction(dataDir, transaction)
		await faults.afterNewLiveRecord?.()
	}

	if (
		(transaction.phase === "old-quarantined" || transaction.phase === "new-live") &&
		existsSync(live) &&
		!existsSync(restoreData) &&
		existsSync(quarantine)
	) {
		if (transaction.registry === "moved") await moveRegistryIntoRestoredLive(dataDir, quarantine)
		transaction = await finalizeRestoreMarkers(
			dataDir,
			{
				...transaction,
				phase: "new-live",
			},
			faults,
		)
	}

	if (transaction.phase === "markers-committed" && existsSync(live) && existsSync(quarantine)) {
		await completeRestoreTransaction(dataDir, transaction, faults)
		return
	}

	throw new Error(
		`restore transaction could not be reconciled safely; phase=${transaction.phase} live=${existsSync(live)} restore=${existsSync(restoreData)} quarantine=${existsSync(quarantine)}`,
	)
}

export const reconcileCheckpointRecovery = Effect.fn("CheckpointService.reconcileRecovery")(function* (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
) {
	const operationId = newCheckpointOperationId()
	const recoveryError = (error: unknown): CheckpointRecoveryError =>
		new CheckpointRecoveryError({
			dataDir: resolve(dataDir),
			operationId,
			message: errorMessage(error),
			cause: errorCause(error),
		})
	yield* Effect.annotateCurrentSpan("maple.checkpoint.operation_id", operationId)
	return yield* withMaintenance(dataDir, operationId, recoveryError, () =>
		Effect.tryPromise({
			try: async () => {
				const resetReconciled = await reconcileResetTransactionUnlocked(dataDir, faults)
				if (!resetReconciled) await reconcileRestoreTransactionUnlocked(dataDir, faults)
			},
			catch: recoveryError,
		}),
	)
})

/**
 * Explicitly remove the live chDB and eventing control stores while preserving
 * the checkpoint registry below `<dataDir>/backups`. Every sound checkpoint is
 * pinned first (see {@link preserveCheckpointsAcrossReset}) so the refresh loop
 * that starts right after cannot rotate it out. The maintenance lock
 * serializes this destructive operation with checkpoint, restore, and archive
 * work. Returns the checkpoints it pinned.
 */
export const resetLiveStorePreservingCheckpoints = Effect.fn("CheckpointService.reset")(function* (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
) {
	const operationId = newCheckpointOperationId()
	const resetError = (error: unknown): CheckpointResetError =>
		new CheckpointResetError({
			dataDir: resolve(dataDir),
			operationId,
			message: errorMessage(error),
			cause: errorCause(error),
		})
	yield* Effect.annotateCurrentSpan("maple.checkpoint.operation_id", operationId)
	return yield* withMaintenance(dataDir, operationId, resetError, () =>
		Effect.gen(function* () {
			const resetReconciled = yield* Effect.tryPromise({
				try: () => reconcileResetTransactionUnlocked(dataDir, faults),
				catch: resetError,
			})
			// The interrupted reset pinned its checkpoints before it began.
			if (resetReconciled) return { preserved: [] }
			yield* Effect.tryPromise({
				try: () => reconcileRestoreTransactionUnlocked(dataDir),
				catch: resetError,
			})
			const preserved = yield* preserveCheckpointsAcrossReset(dataDir, operationId).pipe(
				Effect.mapError(resetError),
			)
			yield* Effect.tryPromise({
				try: () => beginResetTransactionUnlocked(dataDir, operationId, faults),
				catch: resetError,
			})
			yield* Effect.annotateCurrentSpan("maple.checkpoint.preserved", preserved.length)
			return { preserved }
		}),
	)
})

export const restoreCheckpoint = Effect.fn("CheckpointService.restore")(function* (
	dataDir: string,
	selector: "current" | "previous" | CheckpointId = "current",
) {
	const operationId = newCheckpointOperationId()
	const quarantineId = newCheckpointQuarantineId()
	const restoreError = (error: unknown): CheckpointRestoreError =>
		new CheckpointRestoreError({
			dataDir: resolve(dataDir),
			operationId,
			selector,
			message: errorMessage(error),
			cause: errorCause(error),
		})
	yield* Effect.annotateCurrentSpan({
		"maple.checkpoint.operation_id": operationId,
		"maple.checkpoint.selector": selector,
	})
	return yield* withMaintenance(dataDir, operationId, restoreError, () =>
		Effect.tryPromise({
			try: async () => {
				await reconcileResetTransactionUnlocked(dataDir)
				await reconcileRestoreTransactionUnlocked(dataDir)
				const resolvedCheckpoint = await resolveCheckpoint(dataDir, selector)
				const restoreRoot = restoreRootPath(dataDir, operationId)
				const restoreData = restoreDataPath(dataDir, operationId)
				const quarantinePath = restoreQuarantinePath(dataDir, operationId, quarantineId)
				if (existsSync(restoreRoot) || existsSync(quarantinePath)) {
					throw new Error("restore or quarantine path already exists")
				}
				let transaction: RestoreTransaction = {
					formatVersion: 1,
					operationId,
					checkpointId: resolvedCheckpoint.checkpointId,
					quarantineId,
					phase: "intent",
					// @effect-diagnostics-next-line globalDateInEffect:off -- stamped inside an async durable write, not an Effect
					createdAt: new Date().toISOString(),
					validation: null,
				}
				await writeRestoreTransaction(dataDir, transaction)
				await mkdir(restoreRoot, { mode: 0o700 })
				const restored = await restoreResolvedInto(resolvedCheckpoint, restoreData)
				const restoringProcessValidation = restored.validation
				restored.db.close()
				// Do not publish a representation that only the restoring connection can
				// read. Re-exec Maple after close and require the persisted metadata to
				// load and produce the same counts in a wholly fresh chDB process.
				const validation = validateRestoredDatabaseInFreshProcess(
					restoreData,
					restoringProcessValidation,
				)
				if (!validationCountsMatch(resolvedCheckpoint.manifest.validation, validation)) {
					throw new Error("restored checkpoint counts do not match its signed manifest")
				}
				// The registry is renamed across after the swap instead of copied here,
				// which kept a second full copy of every checkpoint.
				if (existsSync(join(restoreData, "backups"))) {
					throw new CheckpointStateError({
						message: "restored store unexpectedly contains a checkpoint registry",
					})
				}
				await durableJson(restoreReadyPath(dataDir, operationId), {
					formatVersion: 1,
					operationId,
					checkpointId: resolvedCheckpoint.checkpointId,
				})
				await syncTree(restoreData, { allowSymlinks: true })
				transaction = { ...transaction, phase: "restore-ready", validation, registry: "moved" }
				await writeRestoreTransaction(dataDir, transaction)
				await reconcileRestoreTransactionUnlocked(dataDir)
				return {
					checkpointId: resolvedCheckpoint.checkpointId,
					quarantinePath,
					validation,
				}
			},
			catch: restoreError,
		}),
	)
})

// Test helper: assert generated operation IDs remain unique and valid without
// exposing an override in production command paths.
export const newCheckpointId = (): CheckpointId => validateCheckpointId(randomUUID())
export const newCheckpointOperationId = (): CheckpointOperationId => validateOperationId(randomUUID())
export const newCheckpointQuarantineId = (): CheckpointQuarantineId => validateQuarantineId(randomUUID())
export const parseCheckpointId = (value: unknown): CheckpointId => validateCheckpointId(value)

// Archive seams record checkpoint selectors as plain journal strings; parse
// them back into the typed selector accepted by `resolveCheckpoint`.
export const parseCheckpointSelector = (value: string): "current" | "previous" | CheckpointId =>
	value === "current" || value === "previous" ? value : validateCheckpointId(value)

// Refuse pre-existing symlink roots even before an operation allocates paths.
export const assertCheckpointRootSafe = (dataDir: string): void => {
	const root = checkpointRoot(dataDir)
	if (existsSync(root) && lstatSync(root).isSymbolicLink()) {
		throw new Error(`refusing symlink checkpoint root: ${root}`)
	}
	if (basename(root) !== "backups") throw new Error("invalid checkpoint root")
}

// Generated chDB config, beside the PID and log files (e.g. ~/.maple/chdb-config.xml).
export const chdbConfigPath = (dataDir: string): string => dataDirSidecarPath(dataDir, "chdb-config.xml")

/**
 * Resolve the chDB config file, generating a backups-enabled default when the
 * user did not supply one.
 *
 * `BACKUP DATABASE default TO Disk('default', …)` (how every checkpoint is
 * taken) needs `<backups><allowed_disk>` in the config of the *running* chDB
 * connection. chDB allows one connection per process, acquired once at start and
 * held for the process lifetime, and `maple checkpoint` is a separate process
 * talking over HTTP: it cannot inject config into a live connection. So a server
 * started without a backups config can never checkpoint. A user-supplied
 * `--chdb-config-file` is honoured untouched. An in-memory store is never
 * checkpointed, so it gets only the MergeTree ingest defaults (`backups: false`).
 */
export const resolveChdbConfigFile = (
	dataDir: string,
	supplied: string | undefined,
	{ backups }: { readonly backups: boolean } = { backups: true },
) =>
	Effect.gen(function* () {
		if (supplied !== undefined) return supplied
		const fs = yield* FileSystem
		const path = chdbConfigPath(dataDir)
		// Regenerated every start: idempotent, and it self-heals a truncated or
		// hand-edited file. Failing to write is not fatal: the server still starts,
		// checkpoints just stay unavailable, which is the old behaviour.
		yield* fs.makeDirectory(dirname(path), { recursive: true }).pipe(Effect.ignore)
		return yield* Effect.try({
			try: () => {
				if (backups) writeBackupConfig(path)
				else writeIngestConfig(path)
				return path
			},
			catch: checkpointFileError,
		}).pipe(Effect.orElseSucceed(() => undefined))
	})
