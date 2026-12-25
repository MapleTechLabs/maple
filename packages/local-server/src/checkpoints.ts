// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { lstat, mkdir, readFile, readdir, rm, rmdir, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
	Number as Num,
	Cause,
	Clock,
	DateTime,
	Duration,
	Effect,
	Exit,
	Option,
	Order,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { HttpClient, HttpClientRequest } from "effect/http"
import { CHDB_VERSION, MAPLE_VERSION } from "./version"
import { serverUrl } from "./local-address"
import { errnoCode, StoreSyscallError, syscallError } from "./store-errors"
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
const validateIdEffect = (value: string, kind: string): Effect.Effect<string, CheckpointStateError> =>
	CHECKPOINT_ID.test(value)
		? Effect.succeed(Str.toLowerCase(value))
		: Effect.fail(new CheckpointStateError({ message: `invalid ${kind} ID: ${value}` }))

/** Synchronous form for plain path helpers; throws the typed failure. */
const validateId = (value: string, kind: string): string => Effect.runSync(validateIdEffect(value, kind))

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const requiredString = (
	record: Record<string, unknown>,
	key: string,
): Effect.Effect<string, CheckpointStateError> => {
	const value = record[key]
	return typeof value !== "string" || value.length === 0
		? Effect.fail(new CheckpointStateError({ message: `invalid ${key}` }))
		: Effect.succeed(value)
}

export const CheckpointId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointId"))
export type CheckpointId = typeof CheckpointId.Type

export const CheckpointOperationId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointOperationId"))
export type CheckpointOperationId = typeof CheckpointOperationId.Type

export const CheckpointQuarantineId = CheckpointUuid.pipe(Schema.brand("@maple/cli/CheckpointQuarantineId"))
export type CheckpointQuarantineId = typeof CheckpointQuarantineId.Type

const IsoDateTime = Schema.String.check(
	Schema.makeFilter((value: string) => Option.isSome(DateTime.make(value)), {
		description: "Expected an ISO date-time string",
	}),
)
const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
/** A real UTC calendar day: "2026-99-99" matches the pattern but would break the date math. */
const isCalendarDay = (value: string): boolean => {
	const parsed = DateTime.make(`${value}T00:00:00Z`)
	return Option.isSome(parsed) && Str.slice(0, 10)(DateTime.formatIso(parsed.value)) === value
}
/** Rows per UTC day for each raw table, with the table's TTL in days, measured on `countedOn`. */
const RetainedDaysSchema = Schema.Struct({
	countedOn: Schema.String.check(
		Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
		Schema.makeFilter(isCalendarDay, { title: "countedOn", expected: "a real UTC calendar day" }),
	),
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

/** Every failure the internal checkpoint steps surface; each public entrypoint remaps it by message. */
type CheckpointFailure =
	| CheckpointStateError
	| StoreSyscallError
	| MaintenanceLockBusyError
	| CheckpointFileError
	| CheckpointPreconditionError
	| LocalQueryError

const isCheckpointFailure = Schema.is(
	Schema.Union([
		CheckpointStateError,
		StoreSyscallError,
		MaintenanceLockBusyError,
		CheckpointFileError,
		CheckpointPreconditionError,
	]),
)

const nowIso = Effect.map(DateTime.now, DateTime.formatIso)
const todayUtc = Effect.map(DateTime.now, DateTime.formatIsoDateUtc)

const stateError = (message: string): CheckpointStateError => new CheckpointStateError({ message })

/** Keeps a typed failure thrown by synchronous code as itself; a raw errno error keeps its code. */
const asCheckpointFailure = (error: unknown): CheckpointFailure =>
	isCheckpointFailure(error) || Schema.is(LocalQueryError)(error)
		? error
		: errnoCode(error) === undefined
			? stateError(errorMessage(error))
			: syscallError(error)

/** A promise-returning filesystem call; its error keeps its message and errno. */
const fsCall = <A>(run: () => Promise<A>): Effect.Effect<A, StoreSyscallError> =>
	Effect.tryPromise({ try: run, catch: syscallError })

/** Synchronous filesystem, chDB or decode work inside a checkpoint step. */
const syncCall = <A>(run: () => A): Effect.Effect<A, CheckpointFailure> =>
	Effect.try({ try: run, catch: asCheckpointFailure })

const isMissing = (error: CheckpointFailure): boolean =>
	Schema.is(StoreSyscallError)(error) && errnoCode(error.cause) === "ENOENT"

/** `effect`, or `fallback` when the path it touches does not exist. */
const orIfMissing = <A, B>(
	effect: Effect.Effect<A, CheckpointFailure>,
	fallback: B,
): Effect.Effect<A | B, CheckpointFailure> =>
	Effect.catchIf(effect, isMissing, () => Effect.succeed(fallback))

/** Runs a test fault hook; production passes none. */
const fault = <Args extends ReadonlyArray<unknown>>(
	hook: ((...args: Args) => void | Promise<void>) | undefined,
	...args: Args
): Effect.Effect<void, CheckpointFailure> =>
	hook === undefined
		? Effect.void
		: Effect.tryPromise({ try: () => Promise.resolve(hook(...args)), catch: asCheckpointFailure })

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

const decodeCheckpointId = Schema.decodeUnknownOption(CheckpointId)
const decodeCheckpointOperationId = Schema.decodeUnknownOption(CheckpointOperationId)
const decodeCheckpointQuarantineId = Schema.decodeUnknownOption(CheckpointQuarantineId)

// Synchronous by contract (ids are parsed in plain code too); the failure is the typed state error.
const validateCheckpointId = (value: unknown, kind = "checkpoint"): CheckpointId =>
	Option.getOrThrowWith(decodeCheckpointId(value), () => stateError(`invalid ${kind} ID: ${String(value)}`))

const validateOperationId = (value: unknown, kind = "operation"): CheckpointOperationId =>
	Option.getOrThrowWith(decodeCheckpointOperationId(value), () =>
		stateError(`invalid ${kind} ID: ${String(value)}`),
	)

const validateQuarantineId = (value: unknown): CheckpointQuarantineId =>
	Option.getOrThrowWith(decodeCheckpointQuarantineId(value), () =>
		stateError(`invalid quarantine ID: ${String(value)}`),
	)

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

const assertContained = (
	root: string,
	candidate: string,
	label: string,
): Effect.Effect<string, CheckpointStateError> => {
	const absoluteRoot = resolve(root)
	const absoluteCandidate = resolve(candidate)
	const rel = relative(absoluteRoot, absoluteCandidate)
	return rel === "" || rel === ".." || Str.startsWith(`..${sep}`)(rel) || isAbsolute(rel)
		? Effect.fail(stateError(`${label} escapes configured root`))
		: Effect.succeed(absoluteCandidate)
}

/** Whether `path` is a symlink; null when it does not exist. */
const isSymlinkOrMissing = (path: string): Effect.Effect<boolean | null, CheckpointFailure> =>
	orIfMissing(
		Effect.map(
			fsCall(() => lstat(path)),
			(info) => info.isSymbolicLink(),
		),
		null,
	)

const assertNoSymlink = (root: string, candidate: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const absoluteRoot = resolve(root)
		const absoluteCandidate = yield* assertContained(absoluteRoot, candidate, "checkpoint path")
		if ((yield* isSymlinkOrMissing(absoluteRoot)) === true)
			return yield* stateError(`refusing symlink checkpoint root: ${absoluteRoot}`)
		const parts = Str.split(sep)(relative(absoluteRoot, absoluteCandidate))
		// Walk down from the root; the first missing component ends the check.
		yield* Effect.reduce(
			parts,
			() => ({ current: absoluteRoot, done: false }),
			(walk, part) => {
				if (walk.done) return Effect.succeed(walk)
				const current = join(walk.current, part)
				return Effect.flatMap(isSymlinkOrMissing(current), (symlink) =>
					symlink === true
						? Effect.fail(stateError(`refusing symlink in checkpoint path: ${current}`))
						: Effect.succeed({ current, done: symlink === null }),
				)
			},
		)
	})

const assertRealDirectory = (path: string, label: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.flatMap(
		fsCall(() => lstat(path)),
		(info) =>
			info.isSymbolicLink() || !info.isDirectory()
				? Effect.fail(stateError(`${label} must be a real directory: ${path}`))
				: Effect.void,
	)

const assertRealFile = (path: string, label: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.flatMap(
		fsCall(() => lstat(path)),
		(info) =>
			info.isSymbolicLink() || !info.isFile()
				? Effect.fail(stateError(`${label} must be a real file: ${path}`))
				: Effect.void,
	)

const assertCheckpointInfrastructureSafe = (dataDir: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const live = resolve(dataDir)
		if (existsSync(live)) yield* assertRealDirectory(live, "live data directory")
		const root = checkpointRoot(dataDir)
		if (!existsSync(root)) return
		yield* assertRealDirectory(root, "checkpoint root")
		yield* Effect.forEach(
			["snapshots", "operations", "pins", "quarantine", "retiring"],
			(child) => {
				const path = join(root, child)
				return existsSync(path) ? assertRealDirectory(path, `checkpoint ${child}`) : Effect.void
			},
			{ discard: true },
		)
		const statePath = checkpointStatePath(dataDir)
		if (existsSync(statePath)) yield* assertRealFile(statePath, "checkpoint state")
	})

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
	// Deliberately NO client-side timeout. The server only notices a client that
	// left at its next progress check, so a timeout here would release the
	// maintenance lock while chDB was still writing the snapshot, and a retry would
	// then rename the directory it writes into. A large store legitimately backs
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
const decodeJsonRow = Schema.decodeUnknownEffect(JsonRow)

const invalidJsonRow = (error: unknown): CheckpointStateError =>
	stateError(`invalid JSONEachRow result: ${errorMessage(error)}`)

const readJsonRows = (
	text: string,
): Effect.Effect<ReadonlyArray<Record<string, unknown>>, CheckpointStateError> =>
	Effect.forEach(
		Arr.filter(
			Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
			(line) => line.length > 0,
		),
		(line) =>
			Effect.try({ try: () => decodeJsonSync(line), catch: invalidJsonRow }).pipe(
				Effect.flatMap((value) => Effect.mapError(decodeJsonRow(value), invalidJsonRow)),
			),
	)

const countFrom = (
	rows: ReadonlyArray<Record<string, unknown>>,
): Effect.Effect<number, CheckpointStateError> => {
	const row = rows[0]
	if (row === undefined) return Effect.fail(stateError("count query returned no rows"))
	const value = row["count()"] ?? row.count
	const count = typeof value === "number" ? value : Number(value ?? 0)
	return !Number.isSafeInteger(count) || count < 0
		? Effect.fail(stateError(`invalid count result: ${String(value)}`))
		: Effect.succeed(count)
}

/** chDB is a synchronous native binding; its query runs inside `Effect.try`. */
const queryRows = (db: Chdb, sql: string) =>
	Effect.flatMap(
		syncCall(() => db.query(sql)),
		readJsonRows,
	)

const queryCount = (db: Chdb, sql: string) => Effect.flatMap(queryRows(db, sql), countFrom)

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
const decodeDayCountRow = Schema.decodeUnknownEffect(DayCountRowSchema)
const TableDefinitionRowSchema = Schema.Struct({ name: Schema.String, engine_full: Schema.String })
const decodeTableDefinitionRow = Schema.decodeUnknownEffect(TableDefinitionRowSchema)

/** Rows per UTC day and each table's TTL, so two measurements taken on different
 * days can still be compared on the days neither side's TTL could have touched. */
const measureRetainedDays = (db: Chdb, countedOn: string): Effect.Effect<RetainedDays, CheckpointFailure> =>
	Effect.gen(function* () {
		const quoted = Arr.join(
			Arr.map(RAW_TELEMETRY_TTL_COLUMNS, ([table]) => `'${table}'`),
			", ",
		)
		const definitionRows = yield* queryRows(
			db,
			`SELECT name, engine_full FROM system.tables WHERE database = 'default' AND name IN (${quoted})`,
		)
		const decodedDefinitions = yield* Effect.forEach(definitionRows, (row) =>
			decodeTableDefinitionRow(row).pipe(Effect.mapError(asCheckpointFailure)),
		)
		const definitions = new Map(
			Arr.map(decodedDefinitions, (row) => [row.name, row.engine_full] as const),
		)
		const tables = yield* Effect.forEach(RAW_TELEMETRY_TTL_COLUMNS, ([table, column]) =>
			Effect.gen(function* () {
				const rows = yield* queryRows(
					db,
					`SELECT toString(toDate(${column}, 'UTC')) AS day, count() AS count FROM ${table} GROUP BY day`,
				)
				const days = yield* Effect.forEach(rows, (row) =>
					Effect.gen(function* () {
						const decoded = yield* decodeDayCountRow(row).pipe(
							Effect.mapError(asCheckpointFailure),
						)
						const count = yield* countFrom([{ count: decoded.count }])
						return [decoded.day, count] as const
					}),
				)
				return [
					table,
					{
						ttlDays: ttlDaysFromDefinition(definitions.get(table) ?? ""),
						days: Rec.fromEntries(days),
					},
				] as const
			}),
		)
		return { countedOn, tables: Rec.fromEntries(tables) }
	})

/** A compared day must be at least this many days from expiry on the later measurement day. */
const RETAINED_MARGIN_DAYS = 2
const VALIDATION_DAY_MS = 86_400_000

/** Opening a store lets TTL merges drop expired rows before merges can be stopped,
 * so days near or past expiry are left out; every other day must match exactly. */
export const retainedDaysMatch = (left: RetainedDays, right: RetainedDays): boolean => {
	const comparedOn = left.countedOn > right.countedOn ? left.countedOn : right.countedOn
	const comparedMs = DateTime.makeUnsafe(`${comparedOn}T00:00:00Z`).epochMilliseconds
	return Arr.every(RAW_TELEMETRY_TTL_COLUMNS, ([table]) => {
		const leftTable = left.tables[table]
		const rightTable = right.tables[table]
		if (leftTable === undefined || rightTable === undefined) return leftTable === rightTable
		// The shorter TTL decides which days either side may already have dropped.
		const knownTtls = Arr.filter(
			[leftTable.ttlDays, rightTable.ttlDays],
			(days): days is number => days !== null,
		)
		const ttlDays = knownTtls.length === 0 ? null : Num.ReducerMin.combineAll(knownTtls)
		const firstKept =
			ttlDays === null
				? null
				: Str.slice(
						0,
						10,
					)(
						DateTime.formatIso(
							DateTime.makeUnsafe(
								Num.subtract(
									comparedMs,
									Num.multiply(
										Num.ReducerMax.combine(
											Num.subtract(ttlDays, RETAINED_MARGIN_DAYS),
											0,
										),
										VALIDATION_DAY_MS,
									),
								),
							),
						),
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

const validateRestoredDatabase = (db: Chdb): Effect.Effect<CheckpointValidation, CheckpointFailure> =>
	Effect.gen(function* () {
		const now = yield* DateTime.now
		return {
			validatedAt: DateTime.formatIso(now),
			traces: yield* queryCount(db, "SELECT count() FROM traces"),
			logs: yield* queryCount(db, "SELECT count() FROM logs"),
			metricsSum: yield* queryCount(db, "SELECT count() FROM metrics_sum"),
			metricsGauge: yield* queryCount(db, "SELECT count() FROM metrics_gauge"),
			metricsHistogram: yield* queryCount(db, "SELECT count() FROM metrics_histogram"),
			metricsExponentialHistogram: yield* queryCount(
				db,
				"SELECT count() FROM metrics_exponential_histogram",
			),
			materializedViews: yield* queryCount(
				db,
				"SELECT count() FROM system.tables WHERE database = 'default' AND engine = 'MaterializedView'",
			),
			retained: yield* Effect.flatMap(todayUtc, (countedOn) => measureRetainedDays(db, countedOn)),
		}
	})

const validateCheckpointDataDirEffect = (
	dataDir: string,
): Effect.Effect<CheckpointValidation, CheckpointFailure> =>
	Effect.gen(function* () {
		const resolvedDataDir = resolve(dataDir)
		if (!isAbsolute(dataDir) || resolvedDataDir !== dataDir)
			return yield* stateError("checkpoint reopen probe requires a normalized absolute data directory")
		if (!existsSync(resolvedDataDir))
			return yield* stateError("checkpoint reopen probe data directory is missing")
		const info = yield* syncCall(() => lstatSync(resolvedDataDir))
		if (info.isSymbolicLink() || !info.isDirectory())
			return yield* stateError("checkpoint reopen probe data directory is not a real directory")
		return yield* Effect.acquireUseRelease(
			syncCall(() => Chdb.open({ dataDir: resolvedDataDir, schemaSql, bootstrapSchema: false })),
			(db) =>
				Effect.andThen(
					syncCall(() => freezeBackgroundMerges(db)),
					validateRestoredDatabase(db),
				),
			(db) => syncCall(() => db.close()),
		)
	})

/** Open and validate a restored store in the current process. Production
 * restore calls this only from the dedicated child-process entrypoint in
 * `bin.ts`; it stays synchronous so the child exits only after chDB has
 * closed cleanly, and throws the typed failure. */
export const validateCheckpointDataDir = (dataDir: string): CheckpointValidation =>
	Effect.runSync(validateCheckpointDataDirEffect(dataDir))

const dirSize = (path: string): Effect.Effect<number, CheckpointFailure> =>
	Effect.gen(function* () {
		const entries = yield* fsCall(() => readdir(path, { withFileTypes: true }))
		return yield* Effect.reduce(
			entries,
			() => 0,
			(total, entry): Effect.Effect<number, CheckpointFailure> => {
				const child = join(path, entry.name)
				if (entry.isSymbolicLink())
					return Effect.fail(stateError(`refusing symlink in checkpoint backup: ${child}`))
				if (entry.isDirectory()) return Effect.map(dirSize(child), (size) => Num.sum(total, size))
				if (entry.isFile())
					return Effect.map(
						fsCall(() => stat(child)),
						(info) => Num.sum(total, info.size),
					)
				return Effect.fail(stateError(`refusing unsupported checkpoint entry: ${child}`))
			},
		)
	})

const invalidJsonError = (error: unknown): CheckpointStateError => stateError(errorMessage(error))

const parseValidation = (value: unknown): Effect.Effect<CheckpointValidation, CheckpointStateError> =>
	Schema.decodeUnknownEffect(CheckpointValidationSchema)(value).pipe(
		Effect.mapError((error) => stateError(`invalid checkpoint validation: ${errorMessage(error)}`)),
	)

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

/** Bounds only a hung probe: reopening and counting a large store takes minutes on a slow disk. */
const REOPEN_PROBE_TIMEOUT = Duration.minutes(30)

/** Re-exec Maple and prove a wholly fresh process can load the restored
 * representation. A successful query in the restoring connection is not
 * sufficient: chDB's persisted metadata is loaded again only on process start.
 * `spawnSync` is kept: the probe must finish before the caller moves on. */
const validateRestoredDatabaseInFreshProcess = (
	dataDir: string,
	expected: CheckpointValidation,
): Effect.Effect<CheckpointValidation, CheckpointFailure> =>
	Effect.gen(function* () {
		// Messages are scrubbed from telemetry, so the span names what the probe ran into.
		const refuse = (outcome: "timed-out" | "failed" | "mismatch", message: string) =>
			Effect.andThen(
				Effect.annotateCurrentSpan("maple.checkpoint.reopen_probe", outcome),
				stateError(message),
			)
		const entry = process.argv[1]
		const childArgs = entry && !Str.startsWith("/$bunfs")(entry) ? [entry] : []
		const child = yield* syncCall(() =>
			spawnSync(process.execPath, childArgs, {
				env: { ...process.env, [CHECKPOINT_REOPEN_PROBE_ENV]: resolve(dataDir) },
				encoding: "utf8",
				timeout: Duration.toMillis(REOPEN_PROBE_TIMEOUT),
				maxBuffer: Num.multiply(1024, 1024),
				stdio: ["ignore", "pipe", "pipe"],
			}),
		)
		const stderr = Str.trim(child.stderr)
		if (child.error)
			return yield* refuse(
				errnoCode(child.error) === "ETIMEDOUT" ? "timed-out" : "failed",
				`fresh-process checkpoint reopen probe failed to run: ${child.error.message}`,
			)
		if (child.status !== 0)
			return yield* refuse(
				"failed",
				`fresh-process checkpoint reopen probe failed${child.signal ? ` (${child.signal})` : ""}` +
					(stderr ? `: ${Str.slice(-4096)(stderr)}` : ""),
			)
		const parsed = yield* Effect.try({
			try: () => decodeJsonSync(Str.trim(child.stdout)),
			catch: invalidJsonError,
		}).pipe(
			Effect.flatMap(parseValidation),
			Effect.mapError((error) =>
				stateError(
					`fresh-process checkpoint reopen probe returned invalid output: ${errorMessage(error)}`,
				),
			),
		)
		if (!validationCountsMatch(expected, parsed))
			return yield* refuse(
				"mismatch",
				"fresh-process checkpoint reopen validation does not match the restoring process",
			)
		return parsed
	})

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
const parseCheckpointManifestEffect = (
	value: unknown,
	expectedCheckpointId?: CheckpointId,
	compatibility: ManifestCompatibility = "build",
): Effect.Effect<CheckpointManifest, CheckpointStateError> =>
	Effect.gen(function* () {
		const manifest = yield* Schema.decodeUnknownEffect(CheckpointManifestSchema)(value).pipe(
			Effect.mapError((error) =>
				stateError(`unsupported or malformed checkpoint manifest: ${errorMessage(error)}`),
			),
		)
		if (expectedCheckpointId && manifest.checkpointId !== expectedCheckpointId)
			return yield* stateError("checkpoint manifest ID does not match its snapshot directory")
		if (!isAbsolute(manifest.sourceDataDir))
			return yield* stateError("checkpoint sourceDataDir must be absolute")
		if (manifest.backupRelativePath !== snapshotBackupRelativePath(manifest.checkpointId))
			return yield* stateError("checkpoint backup path does not match its immutable ID")
		if (
			manifest.formatVersion === MANIFEST_FORMAT_VERSION &&
			manifest.controlRelativePath !== snapshotControlRelativePath(manifest.checkpointId)
		)
			return yield* stateError("checkpoint control-store path does not match its immutable ID")
		if (compatibility === "registry") return manifest
		if (manifest.chdbVersion !== CHDB_VERSION)
			return yield* stateError(
				`checkpoint chDB version mismatch (checkpoint: ${manifest.chdbVersion}; build: ${CHDB_VERSION})`,
			)
		if (manifest.schemaFingerprint !== SCHEMA_FINGERPRINT)
			return yield* stateError(
				`checkpoint schema mismatch (checkpoint: ${manifest.schemaFingerprint}; build: ${SCHEMA_FINGERPRINT})`,
			)
		return manifest
	})

/** Synchronous form for callers outside Effect; throws the typed failure. */
export const parseCheckpointManifest = (
	value: unknown,
	expectedCheckpointId?: CheckpointId,
	compatibility: ManifestCompatibility = "build",
): CheckpointManifest =>
	Effect.runSync(parseCheckpointManifestEffect(value, expectedCheckpointId, compatibility))

const parseCheckpointStateEffect = (value: unknown): Effect.Effect<CheckpointState, CheckpointStateError> =>
	Effect.gen(function* () {
		const state = yield* Schema.decodeUnknownEffect(CheckpointStateSchema)(value).pipe(
			Effect.mapError((error) =>
				stateError(`unsupported or malformed checkpoint state: ${errorMessage(error)}`),
			),
		)
		if (state.previous === state.current)
			return yield* stateError("checkpoint current and previous IDs must differ")
		return state
	})

/** Synchronous form for callers outside Effect; throws the typed failure. */
export const parseCheckpointState = (value: unknown): CheckpointState =>
	Effect.runSync(parseCheckpointStateEffect(value))

const readJsonFile = (path: string): Effect.Effect<unknown, CheckpointFailure> =>
	Effect.flatMap(
		fsCall(() => readFile(path, "utf8")),
		(text) => syncCall(() => decodeJsonSync(text)),
	)

const readStateFileOptional = (dataDir: string): Effect.Effect<CheckpointState | null, CheckpointFailure> =>
	orIfMissing(
		Effect.gen(function* () {
			yield* assertCheckpointInfrastructureSafe(dataDir)
			const raw = yield* readJsonFile(checkpointStatePath(dataDir))
			return yield* parseCheckpointStateEffect(raw)
		}),
		null,
	)

const checkpointLikePaths = (dataDir: string): Effect.Effect<ReadonlyArray<string>, CheckpointFailure> => {
	const root = checkpointRoot(dataDir)
	return orIfMissing(
		Effect.gen(function* () {
			const entries = yield* fsCall(() => readdir(root, { withFileTypes: true }))
			const unsafe = yield* Effect.forEach(entries, (entry) => {
				if (entry.name === "state.json" || entry.name === "quarantine") return Effect.succeedNone
				const path = join(root, entry.name)
				if (!["snapshots", "operations", "pins", "retiring"].includes(entry.name))
					return Effect.succeedSome(path)
				if (!entry.isDirectory()) return Effect.succeedSome(path)
				return Effect.map(
					fsCall(() => readdir(path)),
					(children) => (children.length > 0 ? Option.some(path) : Option.none()),
				)
			})
			return Arr.getSomes(unsafe)
		}),
		[],
	)
}

const assertNoLegacyLayout = (dataDir: string): Effect.Effect<void, CheckpointStateError> => {
	const legacy = Arr.filter(
		Arr.map(["building", "current", "previous"], (name) => join(checkpointRoot(dataDir), name)),
		existsSync,
	)
	return legacy.length > 0
		? Effect.fail(
				stateError(
					`legacy preview checkpoint layout detected; refusing to infer or migrate state. Preserve and move aside after inspection: ${Arr.join(legacy, ", ")}`,
				),
			)
		: Effect.void
}

export const readCheckpointStateEffect = (
	dataDir: string,
): Effect.Effect<CheckpointState, CheckpointFailure> =>
	Effect.gen(function* () {
		yield* assertNoLegacyLayout(dataDir)
		const state = yield* readStateFileOptional(dataDir)
		if (!state) {
			const paths = yield* checkpointLikePaths(dataDir)
			return yield* stateError(
				paths.length === 0
					? `checkpoint state not found at ${checkpointStatePath(dataDir)}`
					: `checkpoint state missing while checkpoint data exists; refusing to infer selection: ${Arr.join(paths, ", ")}`,
			)
		}
		yield* resolveCheckpointEffect(dataDir, state.current, state)
		// `previous` is only ever retired from here, never restored by this path, so
		// one an older build wrote must not make the whole registry unreadable.
		if (state.previous) yield* resolveCheckpointEffect(dataDir, state.previous, state, "registry")
		return state
	})

/** Promise shell for the archive tests, which have not moved to Effect yet. */
export const readCheckpointState = (dataDir: string): Promise<CheckpointState> =>
	Effect.runPromise(readCheckpointStateEffect(dataDir))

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
const currentFromOtherBuild = (dataDir: string): Effect.Effect<ResolvedCheckpoint | undefined> =>
	Effect.gen(function* () {
		const state = yield* readStateFileOptional(dataDir)
		if (!state) return undefined
		const current = yield* resolveCheckpointEffect(dataDir, state.current, state, "registry")
		if (state.previous) yield* resolveCheckpointEffect(dataDir, state.previous, state, "registry")
		return current
	}).pipe(Effect.orElseSucceed(() => undefined))

export const checkpointAvailability = (dataDir: string): Effect.Effect<CheckpointAvailability> =>
	readCheckpointStateEffect(dataDir).pipe(
		Effect.map((state): CheckpointAvailability => ({ available: true, checkpointId: state.current })),
		Effect.catch((error) =>
			Effect.gen(function* () {
				const detail = errorMessage(error)
				const otherBuild = yield* currentFromOtherBuild(dataDir)
				if (otherBuild !== undefined)
					return {
						available: false,
						reason: "other_build",
						checkpointId: otherBuild.checkpointId,
						restoreWith: releaseThatTook(otherBuild.manifest.mapleVersion),
						detail,
					} satisfies CheckpointAvailability
				// A present-but-unreadable state file, or stray checkpoint data beside a
				// missing one, is a fault to surface rather than an empty registry; an
				// unreadable registry is itself "unusable".
				const empty = yield* checkpointLikePaths(dataDir).pipe(
					Effect.map((paths) => !existsSync(checkpointStatePath(dataDir)) && paths.length === 0),
					Effect.orElseSucceed(() => false),
				)
				return empty
					? ({ available: false, reason: "none" } satisfies CheckpointAvailability)
					: ({ available: false, reason: "unusable", detail } satisfies CheckpointAvailability)
			}),
		),
	)

const resolveCheckpointById = (
	dataDir: string,
	checkpointId: CheckpointId,
	compatibility: ManifestCompatibility = "build",
): Effect.Effect<ResolvedCheckpoint, CheckpointFailure> =>
	Effect.gen(function* () {
		yield* assertCheckpointInfrastructureSafe(dataDir)
		const snapshotDir = checkpointSnapshotDir(dataDir, checkpointId)
		const snapshotsRoot = checkpointSnapshotsRoot(dataDir)
		yield* assertNoSymlink(checkpointRoot(dataDir), snapshotsRoot)
		yield* assertNoSymlink(snapshotsRoot, snapshotDir)
		yield* assertNoSymlink(snapshotsRoot, snapshotManifestPath(dataDir, checkpointId))
		yield* assertNoSymlink(snapshotsRoot, snapshotBackupDir(dataDir, checkpointId))
		yield* assertRealDirectory(snapshotDir, "checkpoint snapshot")
		yield* assertRealFile(snapshotManifestPath(dataDir, checkpointId), "checkpoint manifest")
		const rawManifest = yield* readJsonFile(snapshotManifestPath(dataDir, checkpointId))
		const manifest = yield* parseCheckpointManifestEffect(rawManifest, checkpointId, compatibility)
		const backupDir = snapshotBackupDir(dataDir, checkpointId)
		yield* assertRealDirectory(backupDir, "checkpoint backup")
		const actualBackupBytes = yield* dirSize(backupDir)
		if (actualBackupBytes !== manifest.backupBytes)
			return yield* stateError(
				`checkpoint backup size mismatch (manifest: ${manifest.backupBytes}; actual: ${actualBackupBytes})`,
			)
		const controlPath = eventingControlSnapshotPath(dataDir, checkpointId)
		if (manifest.formatVersion === MANIFEST_FORMAT_VERSION) {
			yield* assertNoSymlink(snapshotsRoot, controlPath)
			yield* assertRealFile(controlPath, "checkpoint eventing control snapshot")
			const controlInfo = yield* fsCall(() => stat(controlPath))
			if (controlInfo.size !== manifest.controlBytes)
				return yield* stateError(
					`checkpoint control-store size mismatch (manifest: ${manifest.controlBytes}; actual: ${controlInfo.size})`,
				)
			const controlSha256 = yield* fsCall(() => sha256File(controlPath))
			if (controlSha256 !== manifest.controlSha256)
				return yield* stateError("checkpoint control-store digest mismatch")
			const controlValidation = yield* validateControlSnapshot(controlPath).pipe(
				Effect.mapError(asCheckpointFailure),
			)
			if (!controlValidationMatches(manifest.controlValidation, controlValidation))
				return yield* stateError("checkpoint control-store validation does not match its manifest")
		} else if (existsSync(controlPath)) {
			return yield* stateError("legacy checkpoint contains an unsigned eventing control snapshot")
		}
		return {
			checkpointId,
			dataDir: resolve(dataDir),
			snapshotDir,
			backupDir,
			backupSqlPath: snapshotBackupSqlPath(checkpointId),
			manifest,
		}
	})

/** Resolve one snapshot by id against the registry's own integrity only,
 * without requiring `current` to be restorable by this build. Promise shell for
 * `retained-leftovers.ts`, which has not moved to Effect yet. */
export const resolveCheckpointInRegistry = (
	dataDir: string,
	checkpointId: CheckpointId,
): Promise<ResolvedCheckpoint> => Effect.runPromise(resolveCheckpointById(dataDir, checkpointId, "registry"))

export const resolveCheckpointEffect = (
	dataDir: string,
	selector: "current" | "previous" | CheckpointId = "current",
	knownState?: CheckpointState,
	compatibility: ManifestCompatibility = "build",
): Effect.Effect<ResolvedCheckpoint, CheckpointFailure> =>
	Effect.gen(function* () {
		const state = knownState ?? (yield* readCheckpointStateEffect(dataDir))
		const checkpointId =
			selector === "current" ? state.current : selector === "previous" ? state.previous : selector
		if (!checkpointId) return yield* stateError("no previous checkpoint is selected")
		return yield* resolveCheckpointById(dataDir, checkpointId, compatibility)
	})

/** Promise shell for `archives/generation.ts`, which has not moved to Effect yet. */
export const resolveCheckpoint = (
	dataDir: string,
	selector: "current" | "previous" | CheckpointId = "current",
	knownState?: CheckpointState,
	compatibility: ManifestCompatibility = "build",
): Promise<ResolvedCheckpoint> =>
	Effect.runPromise(resolveCheckpointEffect(dataDir, selector, knownState, compatibility))

/** Open an empty store at `targetDataDir` and restore a backup into it. `configFile` comes from
 *  {@link writeBackupConfig} with the data directory that holds the backup. */
export const openRestoredBackup = (
	configFile: string,
	backupSqlPath: string,
	targetDataDir: string,
): Effect.Effect<Chdb, CheckpointFailure> =>
	syncCall(() => Chdb.open({ dataDir: targetDataDir, schemaSql, configFile, bootstrapSchema: false })).pipe(
		Effect.tap((db) =>
			syncCall(() => {
				db.exec("CREATE DATABASE IF NOT EXISTS default")
				// Before RESTORE in case the stop covers tables created later, and again
				// after it for the tables RESTORE attached.
				freezeBackgroundMerges(db)
				db.exec(
					`RESTORE DATABASE default FROM Disk('src', '${backupSqlPath}') ` +
						"SETTINGS allow_different_database_def=1",
				)
				freezeBackgroundMerges(db)
			}).pipe(Effect.onError(() => Effect.ignore(syncCall(() => db.close())))),
		),
	)

const restoreResolvedInto = (
	resolvedCheckpoint: ResolvedCheckpoint,
	targetDataDir: string,
): Effect.Effect<{ readonly db: Chdb; readonly validation: CheckpointValidation }, CheckpointFailure> => {
	const scratchParent = dirname(targetDataDir)
	const scratchConfig = join(scratchParent, `checkpoint-${randomUUID()}.xml`)
	return Effect.gen(function* () {
		yield* syncCall(() => writeBackupConfig(scratchConfig, resolvedCheckpoint.dataDir))
		const db = yield* openRestoredBackup(scratchConfig, resolvedCheckpoint.backupSqlPath, targetDataDir)
		const validation = yield* Effect.gen(function* () {
			if (resolvedCheckpoint.manifest.formatVersion === MANIFEST_FORMAT_VERSION) {
				// Uninterruptible: its write is a Promise that would outlive an interrupt and race the scratch release.
				yield* restoreControlSnapshot(
					join(resolvedCheckpoint.snapshotDir, "control.sqlite"),
					targetDataDir,
				).pipe(Effect.uninterruptible, Effect.mapError(asCheckpointFailure))
			} else {
				// A legacy checkpoint has no control snapshot: open and close to create an empty store.
				yield* Effect.scoped(Effect.asVoid(openControlStore(targetDataDir))).pipe(
					Effect.mapError(asCheckpointFailure),
				)
			}
			return yield* validateRestoredDatabase(db)
		}).pipe(Effect.onError(() => Effect.ignore(syncCall(() => db.close()))))
		return { db, validation }
	}).pipe(Effect.ensuring(Effect.sync(() => rmSync(scratchConfig, { force: true }))))
}

interface OpenedStore {
	db: Chdb | undefined
}

export interface RestoredCheckpoint {
	readonly checkpointId: CheckpointId
	readonly manifest: CheckpointManifest
	readonly scratchDataDir: string
	readonly db: Chdb
	readonly validation: CheckpointValidation
}

export interface RestoredCheckpointOptions<E> {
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
	readonly beforeRestore?: (scratchDataDir: string) => Effect.Effect<void, E>
}

export const withRestoredCheckpointEffect = <A, E>(
	resolvedCheckpoint: ResolvedCheckpoint,
	options: RestoredCheckpointOptions<E>,
	use: (restored: RestoredCheckpoint) => Effect.Effect<A, E>,
): Effect.Effect<A, E | CheckpointFailure> =>
	Effect.gen(function* () {
		const scratchRoot = resolve(options.scratchRoot)
		const sourceDataDir = resolve(resolvedCheckpoint.dataDir)
		const sourceRelation = relative(sourceDataDir, scratchRoot)
		if (
			scratchRoot === sourceDataDir ||
			(sourceRelation !== "" && sourceRelation !== ".." && !Str.startsWith(`..${sep}`)(sourceRelation))
		)
			return yield* stateError(
				"scratch root must not be the live data directory or one of its descendants",
			)
		if (existsSync(scratchRoot)) {
			const rootInfo = yield* fsCall(() => lstat(scratchRoot))
			if (rootInfo.isSymbolicLink())
				return yield* stateError(`scratch root must not be a symlink: ${scratchRoot}`)
		}
		yield* fsCall(() => mkdir(scratchRoot, { recursive: true }))
		const scratchParentName = options.scratchSubdir ?? `maple-checkpoint-${randomUUID()}`
		// A deterministic scratchSubdir (archive journal) must be a single path
		// segment so it cannot escape the scratch root, and must not already exist so
		// reuse after a crash is unambiguous (the caller reconciles the prior op
		// before allocating a new one).
		if (
			options.scratchSubdir !== undefined &&
			(scratchParentName.length === 0 ||
				Str.includes(sep)(scratchParentName) ||
				Str.includes("/")(scratchParentName) ||
				scratchParentName === "." ||
				scratchParentName === "..")
		)
			return yield* stateError(`invalid scratch subdirectory: ${scratchParentName}`)
		const scratchParent = join(scratchRoot, scratchParentName)
		const scratchDataDir = join(scratchParent, "data")
		// The restored connection, once open; the release closes it whoever owns it then.
		const opened: OpenedStore = { db: undefined }
		return yield* Effect.acquireUseRelease(
			// Created in the acquisition, so an interrupt cannot leave a dir the release does not own.
			Effect.as(
				fsCall(() => mkdir(scratchParent, { mode: 0o700 })),
				opened,
			),
			(holder) =>
				Effect.gen(function* () {
					// The owned scratch dir now exists. Give the caller (archive journal) a
					// seam to durably record that fact BEFORE the restore begins, so a kill
					// mid-restore leaves a reconcilable "scratch-allocated" phase.
					if (options.beforeRestore) yield* options.beforeRestore(scratchDataDir)
					const restored = yield* restoreResolvedInto(resolvedCheckpoint, scratchDataDir)
					holder.db = restored.db
					return yield* use({
						checkpointId: resolvedCheckpoint.checkpointId,
						manifest: resolvedCheckpoint.manifest,
						scratchDataDir,
						db: restored.db,
						validation: restored.validation,
					})
				}),
			(holder) =>
				Effect.gen(function* () {
					const db = holder.db
					if (db !== undefined) yield* syncCall(() => db.close())
					if (options.cleanup !== "never")
						yield* fsCall(() => rm(scratchParent, { recursive: true, force: true }))
				}),
		)
	})

/** A failure thrown by a Promise-API caller's own callback, carried through unchanged. */
class CheckpointCallbackError extends Schema.TaggedError<CheckpointCallbackError>()(
	"@maple/cli/CheckpointCallbackError",
	{ cause: Schema.Defect() },
) {}

const callback = <A>(run: () => A | Promise<A>): Effect.Effect<A, CheckpointCallbackError> =>
	Effect.tryPromise({
		try: () => Promise.resolve(run()),
		catch: (cause) => new CheckpointCallbackError({ cause }),
	})

/** Rejects with a callback's own error, as the Promise API always has. */
const runWithCallbacks = <A, E>(effect: Effect.Effect<A, E | CheckpointCallbackError>): Promise<A> =>
	Effect.runPromise(
		Effect.catchIf(
			effect,
			(error): error is CheckpointCallbackError => Schema.is(CheckpointCallbackError)(error),
			// oxlint-disable-next-line maple/no-effect-die -- the Promise API rejects with the callback's own error, unchanged
			(error) => Effect.die(error.cause),
		),
	)

/** Promise shell for `archives/generation.ts`, which has not moved to Effect yet. */
export const withRestoredCheckpoint = <A>(
	resolvedCheckpoint: ResolvedCheckpoint,
	options: Omit<RestoredCheckpointOptions<never>, "beforeRestore"> & {
		readonly beforeRestore?: (scratchDataDir: string) => void | Promise<void>
	},
	use: (restored: RestoredCheckpoint) => A | Promise<A>,
): Promise<A> => {
	const { beforeRestore, ...rest } = options
	return runWithCallbacks(
		withRestoredCheckpointEffect(
			resolvedCheckpoint,
			beforeRestore === undefined
				? rest
				: { ...rest, beforeRestore: (dir: string) => callback(() => beforeRestore(dir)) },
			(restored) => callback(() => use(restored)),
		),
	)
}

const parseOperation = (value: unknown): Effect.Effect<CheckpointOperation, CheckpointFailure> =>
	Effect.gen(function* () {
		const operation = yield* Schema.decodeUnknownEffect(CheckpointOperationSchema)(value).pipe(
			Effect.mapError(asCheckpointFailure),
		)
		const { baseRevision, baseCurrent, basePrevious } = operation
		if ((baseRevision === null) !== (baseCurrent === null))
			return yield* stateError("checkpoint operation has an inconsistent base state")
		if (baseCurrent === null && basePrevious !== null)
			return yield* stateError(
				"checkpoint operation cannot have a previous checkpoint without a current checkpoint",
			)
		if (baseCurrent !== null && baseCurrent === basePrevious)
			return yield* stateError("checkpoint operation base current and previous must differ")
		return operation
	})

const writeOperation = (
	dataDir: string,
	operation: CheckpointOperation,
	faults: DurabilityFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	fsCall(() => durableJson(operationPath(dataDir, operation.operationId), operation, faults))

const preserveCompletedOperation = (
	dataDir: string,
	operationDirPath: string,
	operationId: CheckpointOperationId,
	faults: DurabilityFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const quarantineRoot = checkpointQuarantineRoot(dataDir)
		if (existsSync(quarantineRoot)) {
			yield* assertNoSymlink(checkpointRoot(dataDir), quarantineRoot)
			yield* assertRealDirectory(quarantineRoot, "checkpoint quarantine")
		}
		yield* fsCall(() => ensurePrivateDirectory(quarantineRoot))
		const preserved = join(quarantineRoot, `completed-operation-${operationId}-${randomUUID()}`)
		yield* fsCall(() => durableRename(operationDirPath, preserved, faults))
		yield* fault(faults.afterCompletedOperationPreserved, preserved)
	})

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
 *  from disk, so it also answers when the server does not. */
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
const readMaintenanceOwner = (lockPath: string): Effect.Effect<LockHolder | "absent" | "uncertain"> => {
	const ownerPath = join(lockPath, "owner.json")
	return Effect.gen(function* () {
		yield* assertRealFile(ownerPath, "maintenance lock owner")
		const raw = yield* readJsonFile(ownerPath)
		return yield* syncCall(() => Schema.decodeUnknownSync(LockHolderSchema)(raw))
	}).pipe(
		Effect.catch((error) =>
			Effect.succeed(isMissing(error) ? ("absent" as const) : ("uncertain" as const)),
		),
	)
}

const lockIsOlderThan = (lockPath: string, ms: number): Effect.Effect<boolean> =>
	Effect.all([fsCall(() => stat(lockPath)), Clock.currentTimeMillis]).pipe(
		Effect.map(([info, now]) => Num.subtract(now, info.mtimeMs) > ms),
		Effect.orElseSucceed(() => false),
	)

/** Our own PID only counts as live when the record names this process
 *  instance; otherwise an earlier container run wrote it under a reused PID. */
const maintenanceOwnerIsLive = (owner: LockHolder, lockPath: string): Effect.Effect<boolean> =>
	// Records without an instance id come from builds that never heartbeat, so
	// only PID liveness can judge them (our PID is alive, so they are refused).
	owner.pid !== process.pid || owner.instanceId === undefined
		? Effect.sync(() => owner.pid === process.pid || isProcessAlive(owner.pid))
		: owner.instanceId === PROCESS_INSTANCE_ID
			? Effect.succeed(true)
			: Effect.map(lockIsOlderThan(lockPath, ORPHANED_LOCK_GRACE_MS), (old) => !old)

const LOCK_HEARTBEAT_MS = 10_000
const LOCK_HEARTBEAT_SOURCE = `const { workerData } = require("node:worker_threads")
const { utimes } = require("node:fs/promises")
const beat = () => { const now = new Date(); utimes(workerData.path, now, now).catch(() => {}) }
setInterval(beat, workerData.intervalMs)`

/** Keeps the lock dir's mtime fresh while held. It runs on a `node:worker_threads`
 *  Worker so a synchronous chDB BACKUP on the main thread cannot stall it; the
 *  returned Effect terminates it. */
const startLockHeartbeat = (
	lockPath: string,
	intervalMs: number,
): Effect.Effect<Effect.Effect<void, CheckpointFailure>, CheckpointFailure> =>
	Effect.map(
		syncCall(() => {
			const worker = new Worker(LOCK_HEARTBEAT_SOURCE, {
				eval: true,
				workerData: { path: lockPath, intervalMs },
			})
			worker.unref()
			return worker
		}),
		(worker) =>
			Effect.asVoid(Effect.tryPromise({ try: () => worker.terminate(), catch: asCheckpointFailure })),
	)

/** A held maintenance lock; `release` stops its heartbeat and removes it. */
interface MaintenanceLock {
	readonly release: Effect.Effect<void, CheckpointFailure>
}

/** Gone only when nothing is at the path: a dangling symlink is still there and blocks `mkdir`. */
const lockIsGone = (lockPath: string): Effect.Effect<boolean> =>
	fsCall(() => lstat(lockPath)).pipe(
		Effect.as(false),
		Effect.catch((error) => Effect.succeed(isMissing(error))),
	)

const uncertainOwnership = (lockPath: string) =>
	stateError(`maintenance lock is present but ownership is uncertain: ${lockPath}`)

const LOCK_CLAIM_RETRIES = 3

/** Create the lock dir. One that went away while being judged is claimed again, a few times at most. */
const claimLockDir = (
	lockPath: string,
	retriesLeft: number = LOCK_CLAIM_RETRIES,
): Effect.Effect<void, CheckpointFailure> =>
	fsCall(() => mkdir(lockPath, { mode: 0o700 })).pipe(
		Effect.catchIf(
			(error) => errnoCode(error.cause) === "EEXIST",
			() => takeOverStaleLock(lockPath, retriesLeft),
		),
		Effect.asVoid,
	)

const OWNER_RECORD_POLLS = 40

/** A holder writes its record just after creating the lock dir and removes it just before the dir,
 *  so a fresh lock without one gets 2 s to show its record or go away. */
const settledMaintenanceOwner = (
	lockPath: string,
	pollsLeft: number = OWNER_RECORD_POLLS,
): Effect.Effect<LockHolder | "absent" | "uncertain"> =>
	Effect.gen(function* () {
		const owner = yield* readMaintenanceOwner(lockPath)
		if (owner !== "absent" || pollsLeft === 0 || (yield* lockIsGone(lockPath))) return owner
		if (yield* lockIsOlderThan(lockPath, ORPHANED_LOCK_GRACE_MS)) return owner
		yield* Effect.sleep("50 millis")
		return yield* settledMaintenanceOwner(lockPath, Num.decrement(pollsLeft))
	})

/** Take the sibling maintenance lock. */
const acquireMaintenance = (
	dataDir: string,
	operationId: CheckpointOperationId,
	heartbeatMs: number = LOCK_HEARTBEAT_MS,
): Effect.Effect<MaintenanceLock, CheckpointFailure> =>
	Effect.gen(function* () {
		const lockPath = maintenanceLockPath(dataDir)
		if (existsSync(lockPath)) yield* assertRealDirectory(lockPath, "maintenance lock")
		// The lock is a *sibling* of the data dir, so its parent (`~/.maple`) may not
		// exist yet — on a fresh CI runner it never does, and the bare mkdir below
		// failed with ENOENT before the lock could be taken.
		yield* fsCall(() => mkdir(dirname(lockPath), { recursive: true }))
		yield* claimLockDir(lockPath)
		const now = yield* DateTime.now
		const owner: MaintenanceOwner = {
			formatVersion: 1,
			operationId,
			pid: process.pid,
			startedAt: DateTime.formatIso(now),
			instanceId: PROCESS_INSTANCE_ID,
		}
		yield* fsCall(() => durableJson(join(lockPath, "owner.json"), owner))
		const stopHeartbeat = yield* startLockHeartbeat(lockPath, heartbeatMs)
		const release = Effect.gen(function* () {
			yield* stopHeartbeat
			const ownerPath = join(lockPath, "owner.json")
			yield* assertRealFile(ownerPath, "maintenance lock owner")
			const raw = yield* readJsonFile(ownerPath)
			const current = yield* syncCall(() => Schema.decodeUnknownSync(MaintenanceOwnerSchema)(raw))
			if (current.operationId !== operationId || current.pid !== process.pid)
				return yield* stateError(`maintenance lock ownership changed unexpectedly: ${lockPath}`)
			yield* fsCall(() => rm(lockPath, { recursive: true }))
			yield* fsCall(() => syncDirectory(dirname(lockPath)))
		})
		return { release }
	})

/** The lock dir already exists: refuse a live or unprovable owner, else quarantine it and retake. */
const takeOverStaleLock = (lockPath: string, retriesLeft: number): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const owner = yield* settledMaintenanceOwner(lockPath)
		if (owner === "absent" && (yield* lockIsGone(lockPath)))
			return yield* retriesLeft > 0
				? claimLockDir(lockPath, Num.decrement(retriesLeft))
				: Effect.fail(uncertainOwnership(lockPath))
		if (owner === "absent" || owner === "uncertain") {
			// The owner record is written right after the lock dir, so an old lock
			// with no record at all is a crash leftover, never a live holder.
			const old = owner === "absent" && (yield* lockIsOlderThan(lockPath, ORPHANED_LOCK_GRACE_MS))
			if (!old) return yield* uncertainOwnership(lockPath)
		} else if (yield* maintenanceOwnerIsLive(owner, lockPath)) {
			return yield* new MaintenanceLockBusyError({
				lockPath,
				pid: owner.pid,
				message:
					`another Maple maintenance operation is active (PID ${owner.pid}). ` +
					`If no Maple process uses this store (for example after a container restart), remove ${lockPath} and retry.`,
			})
		}
		const quarantinedLock = `${lockPath}.quarantine-${randomUUID()}`
		yield* fsCall(() => durableRename(lockPath, quarantinedLock))
		yield* fsCall(() => mkdir(lockPath, { mode: 0o700 }))
	})

/**
 * acquire/use/release where a failed release leads the cause, as `finally` made it the error: a
 * lock left behind is reported even when the work failed, whose failure follows as context.
 */
const releaseFirst = <L, A, E, R, E2, R2>(
	acquire: Effect.Effect<L, E2, R2>,
	use: (held: L) => Effect.Effect<A, E, R>,
	release: (held: L) => Effect.Effect<void, E2, R2>,
): Effect.Effect<A, E | E2, R | R2> =>
	Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			const held = yield* acquire
			const outcome = yield* Effect.exit(restore(use(held)))
			const released = yield* Effect.exit(release(held))
			if (Exit.isFailure(released))
				return yield* Effect.failCause(
					Exit.isFailure(outcome) ? Cause.combine(released.cause, outcome.cause) : released.cause,
				)
			return yield* outcome
		}),
	)

const withMaintenance = <A, E, R>(
	dataDir: string,
	operationId: CheckpointOperationId,
	onLockError: (error: CheckpointFailure) => E,
	use: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.uninterruptible(
		releaseFirst(Effect.mapError(acquireMaintenance(dataDir, operationId), onLockError), use, (lock) =>
			Effect.mapError(lock.release, onLockError),
		),
	)

/** Advance a published operation through its pointer and retention phases. */
const rotateAfterPublish = Effect.fnUntraced(function* (
	dataDir: string,
	operation: CheckpointOperation,
	publishedState: CheckpointState,
) {
	yield* writeOperation(dataDir, { ...operation, phase: "pointer-complete" })
	const retired = yield* retireCheckpointIfEligibleEffect(
		dataDir,
		operation.basePrevious,
		publishedState,
		operation.operationId,
	)
	yield* writeOperation(dataDir, { ...operation, phase: "retention-complete" })
	return retired
})

/** Publish a snapshot whose manifest landed before a crash, then finish its rotation. */
const finishPublishedOperation = Effect.fnUntraced(function* (
	dataDir: string,
	operation: CheckpointOperation,
	state: CheckpointState | null,
	baseMatches: boolean,
	expectedMatches: boolean,
	entryDir: string,
	faults: DurabilityFaults,
) {
	const resolved = yield* resolveCheckpointById(dataDir, operation.checkpointId)
	if (resolved.manifest.operationId !== operation.operationId)
		return yield* stateError("checkpoint manifest operation identity does not match its operation")
	if (!baseMatches && !expectedMatches)
		return yield* stateError("checkpoint operation base no longer matches authoritative state")
	if (baseMatches) {
		if (!["backup-complete", "manifest-complete"].includes(operation.phase))
			return yield* stateError(
				`checkpoint operation phase ${operation.phase} cannot publish its snapshot`,
			)
		if (operation.baseCurrent) yield* resolveCheckpointById(dataDir, operation.baseCurrent, "registry")
		if (operation.basePrevious) yield* resolveCheckpointById(dataDir, operation.basePrevious, "registry")
		yield* writeOperation(dataDir, { ...operation, phase: "manifest-complete" })
		const now = yield* DateTime.now
		const nextState: CheckpointState = {
			formatVersion: 1,
			revision: operation.operationId,
			current: operation.checkpointId,
			previous: operation.baseCurrent,
			committedAt: DateTime.formatIso(now),
		}
		yield* fsCall(() => durableJson(checkpointStatePath(dataDir), nextState))
	}
	const publishedState = yield* readCheckpointStateEffect(dataDir)
	if (
		publishedState.revision !== operation.operationId ||
		publishedState.current !== operation.checkpointId ||
		publishedState.previous !== operation.baseCurrent
	)
		return yield* stateError("checkpoint operation publication did not produce its exact intended state")
	const pending = join(checkpointRetiringRoot(dataDir), `retirement-${operation.operationId}`)
	const retirement =
		operation.phase === "retention-complete"
			? existsSync(pending)
				? pending
				: null
			: yield* rotateAfterPublish(dataDir, operation, publishedState)
	yield* removeCompletedRetirement(retirement, faults)
	yield* preserveCompletedOperation(dataDir, entryDir, operation.operationId, faults)
})

/** A crashed operation that never wrote its manifest: drop its partial snapshot and quarantine it. */
const quarantineUnpublishedOperation = Effect.fnUntraced(function* (
	dataDir: string,
	operation: CheckpointOperation,
	entryDir: string,
) {
	const snapshot = checkpointSnapshotDir(dataDir, operation.checkpointId)
	const quarantineRoot = checkpointQuarantineRoot(dataDir)
	if (existsSync(quarantineRoot)) {
		yield* assertNoSymlink(checkpointRoot(dataDir), quarantineRoot)
		yield* assertRealDirectory(quarantineRoot, "checkpoint quarantine")
	}
	if (existsSync(snapshot)) {
		yield* assertNoSymlink(checkpointSnapshotsRoot(dataDir), snapshot)
		yield* assertRealDirectory(snapshot, "incomplete checkpoint snapshot")
		// Never published and referenced by nothing, but a full store copy: keeping
		// one per failed refresh filled the disk. A crash mid-removal leaves the
		// operation in place, so the next reconcile repeats this.
		yield* fsCall(() => rm(snapshot, { recursive: true }))
		yield* fsCall(() => syncDirectory(checkpointSnapshotsRoot(dataDir)))
	}
	const quarantine = join(quarantineRoot, `operation-${operation.operationId}-${randomUUID()}`)
	yield* fsCall(() => ensurePrivateDirectory(quarantineRoot))
	yield* fsCall(() => ensurePrivateDirectory(quarantine))
	yield* fsCall(() => durableRename(entryDir, join(quarantine, "operation")))
})

export const reconcileCheckpointOperationsEffect = (
	dataDir: string,
	faults: DurabilityFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		yield* assertCheckpointInfrastructureSafe(dataDir)
		const state = yield* readStateFileOptional(dataDir)
		const operationsRoot = checkpointOperationsRoot(dataDir)
		if (existsSync(operationsRoot)) {
			yield* assertNoSymlink(checkpointRoot(dataDir), operationsRoot)
			yield* assertRealDirectory(operationsRoot, "checkpoint operations")
		}
		const entries = yield* orIfMissing(
			fsCall(() => readdir(operationsRoot, { withFileTypes: true })),
			null,
		)
		if (entries === null || entries.length === 0) return
		if (entries.length !== 1)
			return yield* stateError(
				`multiple checkpoint operations require operator inspection: ${Arr.join(
					Arr.map(entries, (entry) => join(operationsRoot, entry.name)),
					", ",
				)}`,
			)
		const entry = entries[0]
		if (entry === undefined) return
		if (!entry.isDirectory() || !Str.startsWith("checkpoint-")(entry.name))
			return yield* stateError(
				`unrecognized checkpoint operation debris: ${join(operationsRoot, entry.name)}`,
			)
		const entryOperationId = yield* syncCall(() =>
			validateOperationId(Str.slice("checkpoint-".length)(entry.name), "operation directory"),
		)
		const entryDir = join(operationsRoot, entry.name)
		const intentPath = join(entryDir, "intent.json")
		yield* assertNoSymlink(operationsRoot, entryDir)
		yield* assertNoSymlink(operationsRoot, intentPath)
		yield* assertRealDirectory(entryDir, "checkpoint operation")
		yield* assertRealFile(intentPath, "checkpoint operation intent")
		const rawOperation = yield* readJsonFile(intentPath)
		const operation = yield* parseOperation(rawOperation)
		if (operation.operationId !== entryOperationId)
			return yield* stateError(
				`checkpoint operation identity mismatch (directory: ${entryOperationId}; intent: ${operation.operationId})`,
			)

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

		if (existsSync(snapshotManifestPath(dataDir, operation.checkpointId)))
			return yield* finishPublishedOperation(
				dataDir,
				operation,
				state,
				baseMatches,
				expectedMatches,
				entryDir,
				faults,
			)
		if (!baseMatches || !["intent", "backup-complete"].includes(operation.phase))
			return yield* stateError("checkpoint operation is missing its manifest in an unsafe state")
		yield* quarantineUnpublishedOperation(dataDir, operation, entryDir)
	})

/** Promise form for the checkpoint tests. */
export const reconcileCheckpointOperations = (
	dataDir: string,
	faults: DurabilityFaults = {},
): Promise<void> => Effect.runPromise(reconcileCheckpointOperationsEffect(dataDir, faults))

const hasPins = (dataDir: string, checkpointId: CheckpointId): Effect.Effect<boolean, CheckpointFailure> => {
	const path = join(checkpointPinsRoot(dataDir), checkpointId)
	return orIfMissing(
		Effect.gen(function* () {
			yield* assertNoSymlink(checkpointRoot(dataDir), checkpointPinsRoot(dataDir))
			yield* assertNoSymlink(checkpointPinsRoot(dataDir), path)
			yield* assertRealDirectory(path, "checkpoint pin reservation")
			const entries = yield* fsCall(() => readdir(path))
			return entries.length > 0
		}),
		false,
	)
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
export const acquireCheckpointPinEffect = (
	dataDir: string,
	checkpointId: string,
	purpose = "archive",
	pinId: string = randomUUID(),
): Effect.Effect<string, CheckpointFailure> =>
	Effect.gen(function* () {
		const validatedCheckpointId = yield* validateIdEffect(checkpointId, "checkpoint")
		// A pin on a checkpoint that does not resolve cannot protect anything; force
		// the caller to pin real, validated state.
		const typedId = yield* syncCall(() => validateCheckpointId(validatedCheckpointId))
		yield* resolveCheckpointEffect(dataDir, typedId)
		return yield* writeCheckpointPin(dataDir, validatedCheckpointId, purpose, pinId)
	})

/** Promise shell for `archives/generation.ts`, which has not moved to Effect yet. */
export const acquireCheckpointPin = (
	dataDir: string,
	checkpointId: string,
	purpose = "archive",
	pinId: string = randomUUID(),
): Promise<string> => Effect.runPromise(acquireCheckpointPinEffect(dataDir, checkpointId, purpose, pinId))

const writeCheckpointPin = (
	dataDir: string,
	checkpointId: string,
	purpose: string,
	pinId: string,
): Effect.Effect<string, CheckpointFailure> =>
	Effect.gen(function* () {
		const validatedCheckpointId = yield* validateIdEffect(checkpointId, "checkpoint")
		if (!PIN_PURPOSE.test(purpose)) return yield* stateError(`invalid checkpoint pin purpose: ${purpose}`)
		const validatedPinId = yield* validateIdEffect(pinId, "pin")
		const pinsRoot = checkpointPinsRoot(dataDir)
		const pinDir = join(pinsRoot, validatedCheckpointId)
		yield* fsCall(() => ensurePrivateDirectory(pinsRoot))
		yield* assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
		yield* fsCall(() => ensurePrivateDirectory(pinDir))
		yield* assertNoSymlink(pinsRoot, pinDir)
		const path = pinFilePath(dataDir, validatedCheckpointId, validatedPinId)
		// A deterministic caller-supplied pinId (archive journal) must target an
		// unused path so post-crash ownership is unambiguous: the journal records
		// this exact pinId before acquisition, and reconciliation releases exactly it.
		if (existsSync(path))
			return yield* stateError(`checkpoint pin already exists; refusing to overwrite: ${path}`)
		const now = yield* DateTime.now
		const pin: CheckpointPin = {
			formatVersion: 1,
			pinId: validatedPinId,
			checkpointId: validatedCheckpointId,
			purpose,
			createdAt: DateTime.formatIso(now),
		}
		yield* fsCall(() => durableJson(path, pin))
		return path
	})

/** Every key of a pin record, in no particular order. */
const PIN_KEYS = new Set(["formatVersion", "pinId", "checkpointId", "purpose", "createdAt"])

/**
 * Validate one exact pin record without removing it. This is shared by session
 * consumers and pin release so a same-path regular-file substitution cannot be
 * mistaken for a live pin.
 */
export const assertCheckpointPinIdentityEffect = (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Effect.Effect<CheckpointPin, CheckpointFailure> =>
	Effect.gen(function* () {
		const validatedCheckpointId = yield* validateIdEffect(checkpointId, "checkpoint")
		const pinsRoot = checkpointPinsRoot(dataDir)
		const pinDir = join(pinsRoot, validatedCheckpointId)
		// The pin file must live directly under the named checkpoint's pin dir.
		const resolvedPinPath = resolve(pinPath)
		if (Str.startsWith(`..${sep}`)(relative(pinDir, resolvedPinPath)))
			return yield* stateError(`pin path escapes checkpoint pin directory: ${pinPath}`)
		if (!Str.endsWith(".json")(resolvedPinPath) || dirname(resolvedPinPath) !== resolve(pinDir))
			return yield* stateError(
				`pin path is not a direct child of the checkpoint pin directory: ${pinPath}`,
			)
		const baseName = basename(resolvedPinPath, ".json")
		yield* assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
		yield* assertNoSymlink(pinsRoot, pinDir)
		if (!existsSync(resolvedPinPath))
			return yield* stateError(`checkpoint pin not found (already released?): ${pinPath}`)
		yield* assertNoSymlink(pinDir, resolvedPinPath)
		yield* assertRealFile(resolvedPinPath, "checkpoint pin")
		const parsed = yield* readJsonFile(resolvedPinPath)
		const mismatch = stateError(`checkpoint pin identity mismatch: ${pinPath}`)
		if (
			!isRecord(parsed) ||
			Arr.some(Rec.keys(parsed), (key) => !PIN_KEYS.has(key)) ||
			Arr.some([...PIN_KEYS], (key) => !(key in parsed)) ||
			parsed.formatVersion !== 1
		)
			return yield* mismatch
		// Checked in the order the record was always checked, so the first bad field names the failure.
		const pinIdField = yield* requiredString(parsed, "pinId")
		if ((yield* validateIdEffect(pinIdField, "pin")) !== baseName) return yield* mismatch
		const checkpointField = yield* requiredString(parsed, "checkpointId")
		if ((yield* validateIdEffect(checkpointField, "checkpoint")) !== validatedCheckpointId)
			return yield* mismatch
		const purpose = yield* requiredString(parsed, "purpose")
		if ((expectedPurpose !== undefined && purpose !== expectedPurpose) || !PIN_PURPOSE.test(purpose))
			return yield* mismatch
		const createdAt = yield* requiredString(parsed, "createdAt")
		if (Option.isNone(DateTime.make(createdAt))) return yield* mismatch
		// SAFETY: the complete pin key set, identifiers, purpose, version, and timestamp were validated above.
		return parsed as unknown as CheckpointPin
	})

/** Promise shell for `archives/legacy-calibration.ts`, which has not moved to Effect yet. */
export const assertCheckpointPinIdentity = (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Promise<CheckpointPin> =>
	Effect.runPromise(assertCheckpointPinIdentityEffect(dataDir, checkpointId, pinPath, expectedPurpose))

/**
 * Release a pin acquired by {@link acquireCheckpointPin}. Only the exact owned
 * pin record at `pinPath` is removed. If the path is absent, belongs to a
 * different checkpoint, or does not match the recorded pin identity, nothing is
 * deleted and the call fails closed — over-retention is always preferred.
 */
export const releaseCheckpointPinEffect = (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Effect.Effect<void, CheckpointFailure> =>
	Effect.andThen(
		assertCheckpointPinIdentityEffect(dataDir, checkpointId, pinPath, expectedPurpose),
		fsCall(() => durableRemove(resolve(pinPath))),
	)

/** Promise shell for the archive modules, which have not moved to Effect yet. */
export const releaseCheckpointPin = (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
	expectedPurpose?: string,
): Promise<void> =>
	Effect.runPromise(releaseCheckpointPinEffect(dataDir, checkpointId, pinPath, expectedPurpose))

/**
 * Run `fn` while holding the sibling maintenance lock so checkpoint creation,
 * restore, reset, and archive operations cannot overlap. A live owner is busy;
 * an unprovable owner fails closed; a provably dead owner is reconciled by
 * exact operation identity (see {@link acquireMaintenance}). PID age alone never
 * authorizes deletion. The lock is released when `fn` settles. Promise shell for
 * the archive and leftovers modules, which have not moved to Effect yet.
 */
export const withMaintenanceLock = <A>(
	dataDir: string,
	operationId: string,
	fn: () => A | Promise<A>,
	options: { readonly heartbeatMs?: number } = {},
): Promise<A> => runWithCallbacks(withMaintenanceLockEffect(dataDir, operationId, callback(fn), options))

/** {@link withMaintenanceLock} for Effect work: the lock is released however `effect` ends. */
export const withMaintenanceLockEffect = <A, E, R>(
	dataDir: string,
	operationId: string,
	effect: Effect.Effect<A, E, R>,
	options: { readonly heartbeatMs?: number } = {},
): Effect.Effect<A, E | CheckpointFailure, R> =>
	releaseFirst(
		Effect.flatMap(
			syncCall(() => validateOperationId(operationId)),
			(id) => acquireMaintenance(dataDir, id, options.heartbeatMs),
		),
		() => effect,
		(lock) => lock.release,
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

const readRetirementRecord = (path: string) =>
	Effect.flatMap(readJsonFile(path), (raw) =>
		syncCall(() => Schema.decodeUnknownSync(RetirementRecordSchema)(raw)),
	)

export const retireCheckpointIfEligibleEffect = (
	dataDir: string,
	checkpointId: CheckpointId | null,
	state: CheckpointState,
	retirementId: CheckpointOperationId = newCheckpointOperationId(),
	faults: DurabilityFaults = {},
): Effect.Effect<string | null, CheckpointFailure> =>
	Effect.gen(function* () {
		if (!checkpointId || state.current === checkpointId || state.previous === checkpointId) return null
		if (yield* hasPins(dataDir, checkpointId)) return null
		const retirementRoot = checkpointRetiringRoot(dataDir)
		const retirement = join(retirementRoot, `retirement-${retirementId}`)
		const retirementIntent = join(retirement, "intent.json")
		const retirementComplete = join(retirement, "complete.json")
		const retiredSnapshot = join(retirement, checkpointId)
		if (existsSync(checkpointRetiringRoot(dataDir))) {
			yield* assertNoSymlink(checkpointRoot(dataDir), retirementRoot)
			yield* assertRealDirectory(retirementRoot, "checkpoint retirement root")
		}
		if (!existsSync(retirement)) {
			yield* resolveCheckpointEffect(dataDir, checkpointId, state, "registry")
			yield* fsCall(() => ensurePrivateDirectory(retirement))
			yield* fsCall(() =>
				durableJson(retirementIntent, {
					formatVersion: 1,
					retirementId,
					checkpointId,
					stateRevision: state.revision,
				}),
			)
			yield* fault(faults.afterRetirementIntent, retirement)
		} else {
			yield* assertNoSymlink(retirementRoot, retirement)
			yield* assertRealDirectory(retirement, "checkpoint retirement")
			yield* assertNoSymlink(retirement, retirementIntent)
			yield* assertRealFile(retirementIntent, "checkpoint retirement intent")
			const parsed = yield* readRetirementRecord(retirementIntent)
			if (
				parsed.retirementId !== retirementId ||
				parsed.checkpointId !== checkpointId ||
				parsed.stateRevision !== state.revision
			)
				return yield* stateError(`checkpoint retirement identity mismatch: ${retirement}`)
		}
		if (existsSync(retirementComplete)) {
			yield* assertNoSymlink(retirement, retirementComplete)
			yield* assertRealFile(retirementComplete, "checkpoint retirement completion")
			const complete = yield* readRetirementRecord(retirementComplete)
			if (
				complete.retirementId !== retirementId ||
				complete.checkpointId !== checkpointId ||
				complete.stateRevision !== state.revision
			)
				return yield* stateError(`checkpoint retirement completion identity mismatch: ${retirement}`)
			if (existsSync(checkpointSnapshotDir(dataDir, checkpointId)) || existsSync(retiredSnapshot))
				return yield* stateError("completed checkpoint retirement still has snapshot data")
			return retirement
		}
		const source = checkpointSnapshotDir(dataDir, checkpointId)
		const sourceExists = existsSync(source)
		const retiredExists = existsSync(retiredSnapshot)
		if (sourceExists && retiredExists)
			return yield* stateError("checkpoint retirement has both source and retired snapshots")
		if (sourceExists) {
			yield* assertNoSymlink(checkpointSnapshotsRoot(dataDir), source)
			yield* fsCall(() => durableRename(source, retiredSnapshot, faults))
			yield* fault(faults.afterRetirementRename, retirement)
		}
		if (existsSync(retiredSnapshot)) {
			yield* fsCall(() => rm(retiredSnapshot, { recursive: true }))
			yield* fsCall(() => syncDirectory(retirement))
			yield* fault(faults.afterRetiredSnapshotRemoval, retirement)
		}
		yield* fsCall(() =>
			durableJson(retirementComplete, {
				formatVersion: 1,
				retirementId,
				checkpointId,
				stateRevision: state.revision,
			}),
		)
		yield* fault(faults.afterRetirementComplete, retirement)
		return retirement
	})

/** Promise shell for the archive tests, which have not moved to Effect yet. */
export const retireCheckpointIfEligible = (
	dataDir: string,
	checkpointId: CheckpointId | null,
	state: CheckpointState,
	retirementId: CheckpointOperationId = newCheckpointOperationId(),
	faults: DurabilityFaults = {},
): Promise<string | null> =>
	Effect.runPromise(retireCheckpointIfEligibleEffect(dataDir, checkpointId, state, retirementId, faults))

const removeCompletedRetirement = (
	retirement: string | null,
	faults: DurabilityFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		if (!retirement || !existsSync(retirement)) return
		const intent = join(retirement, "intent.json")
		const complete = join(retirement, "complete.json")
		yield* assertNoSymlink(dirname(retirement), retirement)
		yield* assertRealDirectory(retirement, "checkpoint retirement")
		const names = yield* fsCall(() => readdir(retirement))
		const entries = Arr.sort(names, Order.String)
		if (entries.length !== 2 || entries[0] !== "complete.json" || entries[1] !== "intent.json")
			return yield* stateError(
				`completed checkpoint retirement contains unexpected state: ${retirement}`,
			)
		yield* assertNoSymlink(retirement, intent)
		yield* assertNoSymlink(retirement, complete)
		yield* assertRealFile(intent, "checkpoint retirement intent")
		yield* assertRealFile(complete, "checkpoint retirement completion")
		const intentValue = yield* readRetirementRecord(intent)
		const completeValue = yield* readRetirementRecord(complete)
		if (encodeJson(intentValue) !== encodeJson(completeValue))
			return yield* stateError(`checkpoint retirement records do not match: ${retirement}`)
		const cleanup = `${retirement}.cleanup-${randomUUID()}`
		yield* fsCall(() => durableRename(retirement, cleanup, faults))
		yield* fault(faults.afterRetirementCleanupRename, cleanup)
		yield* fsCall(() => rm(cleanup, { recursive: true }))
		yield* fsCall(() => syncDirectory(dirname(cleanup)))
		yield* fault(faults.afterRetirementCleanupRemoval, cleanup)
	})

const VALIDATION_SCRATCH_ENTRY =
	/^maple-checkpoint-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SWEEP_ENTRY_PREFIX = "sweep-"

/** Remove every directory entry of `root` that `owned` accepts, then sync `root`. */
const removeOwnedEntries = (root: string, owned: (name: string) => boolean) =>
	Effect.gen(function* () {
		const entries = yield* fsCall(() => readdir(root, { withFileTypes: true }))
		yield* Effect.forEach(
			Arr.filter(entries, (entry) => entry.isDirectory() && owned(entry.name)),
			(entry) => fsCall(() => rm(join(root, entry.name), { recursive: true })),
			{ discard: true },
		)
		yield* fsCall(() => syncDirectory(root))
	})

/** Remove restores a killed validation left behind. Only the random
 * `maple-checkpoint-<uuid>` names `withRestoredCheckpoint` allocates here are
 * touched; the caller holds the maintenance lock, so none is in use. */
const clearValidationScratch = (dataDir: string): Effect.Effect<void, CheckpointFailure> => {
	const root = checkpointValidationScratchRoot(dataDir)
	if (!existsSync(root)) return Effect.void
	return Effect.andThen(
		assertRealDirectory(root, "checkpoint validation scratch root"),
		removeOwnedEntries(root, (name) => VALIDATION_SCRATCH_ENTRY.test(name)),
	)
}

const unreferencedCheckpointIds = (
	dataDir: string,
	state: CheckpointState,
): Effect.Effect<ReadonlyArray<CheckpointId>, CheckpointFailure> =>
	Effect.gen(function* () {
		const root = checkpointSnapshotsRoot(dataDir)
		if (!existsSync(root)) return []
		const entries = yield* fsCall(() => readdir(root, { withFileTypes: true }))
		const ids = yield* Effect.forEach(
			Arr.filter(entries, (entry) => entry.isDirectory() && CHECKPOINT_ID.test(entry.name)),
			(entry) =>
				Effect.gen(function* () {
					const checkpointId = yield* syncCall(() => validateCheckpointId(entry.name))
					if (checkpointId === state.current || checkpointId === state.previous)
						return Option.none()
					const pinned = yield* hasPins(dataDir, checkpointId)
					return pinned ? Option.none() : Option.some(checkpointId)
				}),
		)
		return Arr.getSomes(ids)
	})

/** Retire one unreferenced, unpinned snapshot. The rename into `retiring/` is
 * the commit point: a `sweep-*` entry is owned by construction and any left by
 * a crash is removed by the next sweep. */
const retireUnreferencedCheckpoint = (
	dataDir: string,
	checkpointId: CheckpointId,
	state: CheckpointState,
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		if (checkpointId === state.current || checkpointId === state.previous) return
		if (yield* hasPins(dataDir, checkpointId)) return
		// Only a snapshot with a sound manifest is proven to be a finished checkpoint.
		const resolved = yield* resolveCheckpointById(dataDir, checkpointId, "registry")
		const retiringRoot = checkpointRetiringRoot(dataDir)
		yield* fsCall(() => ensurePrivateDirectory(retiringRoot))
		yield* assertNoSymlink(checkpointRoot(dataDir), retiringRoot)
		const retired = join(retiringRoot, `${SWEEP_ENTRY_PREFIX}${checkpointId}-${randomUUID()}`)
		yield* fsCall(() => durableRename(resolved.snapshotDir, retired))
		yield* fsCall(() => rm(retired, { recursive: true }))
		yield* fsCall(() => syncDirectory(retiringRoot))
	})

const removeSweepDebris = (dataDir: string): Effect.Effect<void, CheckpointFailure> => {
	const retiringRoot = checkpointRetiringRoot(dataDir)
	if (!existsSync(retiringRoot)) return Effect.void
	return Effect.andThen(
		assertRealDirectory(retiringRoot, "checkpoint retirement root"),
		removeOwnedEntries(retiringRoot, Str.startsWith(SWEEP_ENTRY_PREFIX)),
	)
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
		yield* removeSweepDebris(dataDir).pipe(Effect.ignore)
		const candidates = yield* unreferencedCheckpointIds(dataDir, state).pipe(
			Effect.orElseSucceed((): ReadonlyArray<CheckpointId> => []),
		)
		const outcomes = yield* Effect.forEach(candidates, (checkpointId) =>
			retireUnreferencedCheckpoint(dataDir, checkpointId, state).pipe(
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
): Effect.Effect<ReadonlyArray<CheckpointId>, CheckpointFailure> =>
	Effect.gen(function* () {
		// A registry this build cannot read cannot rotate either: every later
		// checkpoint refuses it. It needs no pin and must not block the reset.
		const state = yield* readStateFileOptional(dataDir).pipe(Effect.orElseSucceed(() => null))
		if (state === null) return []
		const candidates = yield* snapshotIds(dataDir)
		const preserved = yield* Effect.forEach(candidates, (checkpointId) =>
			Effect.gen(function* () {
				const resolved = yield* resolveCheckpointById(dataDir, checkpointId, "registry").pipe(
					Effect.option,
				)
				if (Option.isNone(resolved)) return Option.none<CheckpointId>()
				// A failed pin write fails the reset: clearing the store while a kept
				// checkpoint stays retirable would break the promise the reset makes.
				yield* writeCheckpointPin(
					dataDir,
					checkpointId,
					`${RESET_PRESERVED_PIN_PURPOSE}:${operationId}`,
					randomUUID(),
				)
				return Option.some(checkpointId)
			}),
		)
		return Arr.getSomes(preserved)
	})

const snapshotIds = (dataDir: string): Effect.Effect<ReadonlyArray<CheckpointId>, CheckpointFailure> =>
	Effect.gen(function* () {
		const root = checkpointSnapshotsRoot(dataDir)
		if (!existsSync(root)) return []
		yield* assertRealDirectory(root, "checkpoint snapshots")
		const entries = yield* fsCall(() => readdir(root, { withFileTypes: true }))
		return yield* syncCall(() =>
			Arr.map(
				Arr.filter(entries, (entry) => entry.isDirectory() && CHECKPOINT_ID.test(entry.name)),
				(entry) => validateCheckpointId(entry.name),
			),
		)
	})

export interface PreservedCheckpointPin {
	readonly checkpointId: CheckpointId
	readonly pinPath: string
	readonly purpose: string
	readonly createdAt: string
	readonly snapshotExists: boolean
}

/** Every reset-preservation pin, whether or not its snapshot still exists. */
export const listPreservedCheckpointPinsEffect = (
	dataDir: string,
): Effect.Effect<ReadonlyArray<PreservedCheckpointPin>, CheckpointFailure> =>
	Effect.gen(function* () {
		const pinsRoot = checkpointPinsRoot(dataDir)
		if (!existsSync(pinsRoot)) return []
		yield* assertNoSymlink(checkpointRoot(dataDir), pinsRoot)
		yield* assertRealDirectory(pinsRoot, "checkpoint pins")
		const dirs = yield* fsCall(() => readdir(pinsRoot, { withFileTypes: true }))
		const perCheckpoint = yield* Effect.forEach(
			Arr.filter(dirs, (dir) => dir.isDirectory() && CHECKPOINT_ID.test(dir.name)),
			(dir) =>
				Effect.gen(function* () {
					const checkpointId = yield* syncCall(() => validateCheckpointId(dir.name))
					const files = yield* fsCall(() =>
						readdir(join(pinsRoot, dir.name), { withFileTypes: true }),
					)
					const pins = yield* Effect.forEach(
						Arr.filter(files, (file) => file.isFile() && Str.endsWith(".json")(file.name)),
						(file) =>
							Effect.gen(function* () {
								const pinPath = join(pinsRoot, dir.name, file.name)
								const pin = yield* assertCheckpointPinIdentityEffect(
									dataDir,
									checkpointId,
									pinPath,
								)
								if (!Str.startsWith(`${RESET_PRESERVED_PIN_PURPOSE}:`)(pin.purpose))
									return Option.none<PreservedCheckpointPin>()
								return Option.some<PreservedCheckpointPin>({
									checkpointId,
									pinPath,
									purpose: pin.purpose,
									createdAt: pin.createdAt,
									snapshotExists: existsSync(checkpointSnapshotDir(dataDir, checkpointId)),
								})
							}),
					)
					return Arr.getSomes(pins)
				}),
		)
		return Arr.flatten(perCheckpoint)
	})

/** Promise shell for `retained-leftovers.ts`, which has not moved to Effect yet. */
export const listPreservedCheckpointPins = (
	dataDir: string,
): Promise<ReadonlyArray<PreservedCheckpointPin>> =>
	Effect.runPromise(listPreservedCheckpointPinsEffect(dataDir))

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
			const pins = yield* listPreservedCheckpointPinsEffect(dataDir)
			yield* Effect.forEach(
				pins,
				(pin) => releaseCheckpointPinEffect(dataDir, pin.checkpointId, pin.pinPath, pin.purpose),
				{ discard: true },
			)
			const state = yield* readStateFileOptional(dataDir)
			const retired = state === null ? [] : yield* sweepUnreferencedCheckpoints(dataDir, state)
			return { released: [...new Set(Arr.map(pins, (pin) => pin.checkpointId))], retired }
		}).pipe(Effect.mapError(retainedError)),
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
	Effect.gen(function* () {
		if (!existsSync(checkpointFailuresPath(dataDir))) return null
		const raw = yield* readJsonFile(checkpointFailuresPath(dataDir))
		return yield* Schema.decodeUnknownEffect(CheckpointFailuresSchema)(raw)
	}).pipe(Effect.orElseSucceed(() => null))

const recordCheckpointFailure = (dataDir: string, message: string): Effect.Effect<void> =>
	Effect.flatMap(Effect.all([readCheckpointFailures(dataDir), DateTime.now]), ([previous, now]) =>
		fsCall(() =>
			durableJson(checkpointFailuresPath(dataDir), {
				formatVersion: 1,
				consecutiveFailures: Num.increment(previous?.consecutiveFailures ?? 0),
				lastFailureAt: DateTime.formatIso(now),
				lastError: Str.slice(0, 2048)(message),
			} satisfies CheckpointFailures),
		),
	).pipe(Effect.ignore)

const clearCheckpointFailures = (dataDir: string): Effect.Effect<void> =>
	existsSync(checkpointFailuresPath(dataDir))
		? fsCall(() => durableRemove(checkpointFailuresPath(dataDir))).pipe(Effect.ignore)
		: Effect.void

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
		const cap = Num.ReducerMax.combine(base, Duration.toMillis(MAX_REFRESH_BACKOFF))
		const delay =
			consecutiveFailures === 0
				? base
				: Num.ReducerMin.combine(
						Num.multiply(base, 2 ** Num.ReducerMin.combine(consecutiveFailures, 20)),
						cap,
					)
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

interface PreparedCheckpoint {
	readonly oldState: CheckpointState | null
	readonly operation: CheckpointOperation
	readonly snapshot: string
	readonly startedAt: string
}

/** Reconcile leftovers, check the registry and record the operation intent before the backup. */
const prepareCheckpoint = Effect.fnUntraced(function* (
	options: CheckpointOptions,
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
) {
	yield* assertCheckpointRootSafeEffect(options.dataDir)
	yield* assertCheckpointInfrastructureSafe(options.dataDir)
	yield* assertNoLegacyLayout(options.dataDir)
	yield* reconcileCheckpointOperationsEffect(options.dataDir, options.faults)
	yield* clearValidationScratch(options.dataDir)
	const oldState = yield* readStateFileOptional(options.dataDir)
	if (!oldState) {
		const strays = yield* checkpointLikePaths(options.dataDir)
		if (strays.length > 0)
			return yield* stateError(
				"checkpoint state is missing while checkpoint data exists; refusing to infer selection",
			)
	}
	// The registry has to be sound before it gains an entry, but neither
	// existing checkpoint has to be restorable by this build: the new
	// one supersedes `current`, and `previous` is about to be retired.
	if (oldState) {
		yield* resolveCheckpointEffect(options.dataDir, oldState.current, oldState, "registry")
		if (oldState.previous)
			yield* resolveCheckpointEffect(options.dataDir, oldState.previous, oldState, "registry")
	}
	yield* Effect.forEach(
		[
			checkpointRoot(options.dataDir),
			checkpointSnapshotsRoot(options.dataDir),
			checkpointOperationsRoot(options.dataDir),
			checkpointPinsRoot(options.dataDir),
			checkpointQuarantineRoot(options.dataDir),
			checkpointRetiringRoot(options.dataDir),
		],
		(path) => fsCall(() => ensurePrivateDirectory(path)),
		{ discard: true },
	)
	const startedAt = yield* nowIso
	const operation: CheckpointOperation = {
		formatVersion: 1,
		operationId,
		checkpointId,
		baseRevision: oldState?.revision ?? null,
		baseCurrent: oldState?.current ?? null,
		basePrevious: oldState?.previous ?? null,
		phase: "intent",
		startedAt,
	}
	yield* writeOperation(options.dataDir, operation, options.faults)
	const snapshot = checkpointSnapshotDir(options.dataDir, checkpointId)
	yield* assertNoSymlink(checkpointSnapshotsRoot(options.dataDir), snapshot)
	yield* fsCall(() => mkdir(snapshot, { mode: 0o700 }))
	return { oldState, operation, snapshot, startedAt }
})

/** Validate the backed-up snapshot in a fresh process, then publish it and rotate the registry. */
const commitCheckpoint = Effect.fnUntraced(function* (
	options: CheckpointOptions,
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
	prepared: PreparedCheckpoint,
	controlPath: string,
	controlValidation: EventingControlSnapshotValidation,
) {
	const { oldState, snapshot, startedAt } = prepared
	let operation: CheckpointOperation = { ...prepared.operation, phase: "backup-complete" }
	yield* writeOperation(options.dataDir, operation, options.faults)
	const backupBytes = yield* dirSize(snapshotBackupDir(options.dataDir, checkpointId))
	const controlInfo = yield* fsCall(() => stat(controlPath))
	const controlSha256 = yield* fsCall(() => sha256File(controlPath))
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
		backupBytes,
		controlRelativePath: snapshotControlRelativePath(checkpointId),
		controlBytes: controlInfo.size,
		controlSha256,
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
	const validation = yield* withRestoredCheckpointEffect(
		provisional,
		{ scratchRoot: checkpointValidationScratchRoot(options.dataDir), cleanup: "always" },
		(restored) =>
			// Restore also demands a reopen in a fresh process (chDB reloads
			// persisted metadata only at process start); hold creation to the
			// same bar so no published checkpoint fails it later.
			Effect.andThen(
				syncCall(() => restored.db.close()),
				validateRestoredDatabaseInFreshProcess(restored.scratchDataDir, restored.validation),
			),
	)
	const scratchRoot = checkpointValidationScratchRoot(options.dataDir)
	if (existsSync(scratchRoot)) {
		const leftovers = yield* fsCall(() => readdir(scratchRoot))
		if (leftovers.length === 0) yield* fsCall(() => rmdir(scratchRoot))
	}
	const manifest: CheckpointManifest = { ...provisionalManifest, validation }
	yield* fsCall(() =>
		durableJson(snapshotManifestPath(options.dataDir, checkpointId), manifest, options.faults),
	)
	yield* fsCall(() => syncDirectory(snapshot))
	operation = { ...operation, phase: "manifest-complete" }
	yield* writeOperation(options.dataDir, operation, options.faults)
	const committedAt = yield* nowIso
	const state: CheckpointState = {
		formatVersion: 1,
		revision: operationId,
		current: checkpointId,
		previous: oldState?.current ?? null,
		committedAt,
	}
	yield* fsCall(() => durableJson(checkpointStatePath(options.dataDir), state, options.faults))
	operation = { ...operation, phase: "pointer-complete" }
	yield* writeOperation(options.dataDir, operation, options.faults)
	const retirement = yield* retireCheckpointIfEligibleEffect(
		options.dataDir,
		oldState?.previous ?? null,
		state,
		operationId,
		options.faults,
	)
	operation = { ...operation, phase: "retention-complete" }
	yield* writeOperation(options.dataDir, operation, options.faults)
	yield* removeCompletedRetirement(retirement, options.faults)
	yield* preserveCompletedOperation(
		options.dataDir,
		operationDir(options.dataDir, operationId),
		operationId,
		options.faults,
	)
	return { checkpointId, path: snapshot, state, manifest }
})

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
	const lockError = (error: CheckpointFailure): CheckpointCreateError | CheckpointPreconditionError =>
		isMaintenanceLockBusy(error)
			? new CheckpointPreconditionError({ dataDir: resolve(options.dataDir), message: error.message })
			: createError("lock")(error)
	return yield* withMaintenance(options.dataDir, operationId, lockError, () =>
		Effect.gen(function* () {
			const prepared = yield* prepareCheckpoint(options, operationId, checkpointId).pipe(
				Effect.mapError(createError("prepare")),
			)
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
			yield* Effect.gen(function* () {
				yield* fsCall(() => syncTree(snapshotBackupDir(options.dataDir, checkpointId)))
				yield* assertNoSymlink(checkpointSnapshotsRoot(options.dataDir), controlPath)
				yield* assertRealFile(controlPath, "checkpoint eventing control snapshot")
			}).pipe(Effect.mapError(createError("sync")))
			const controlValidation = yield* validateControlSnapshot(controlPath).pipe(
				Effect.mapError(createError("control")),
			)
			const created = yield* commitCheckpoint(
				options,
				operationId,
				checkpointId,
				prepared,
				controlPath,
				controlValidation,
			).pipe(Effect.mapError(createError("commit")))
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

const parseResetTransaction = (
	value: unknown,
	expectedDataDir: string,
): Effect.Effect<ResetTransaction, CheckpointFailure> =>
	Effect.gen(function* () {
		const transaction = yield* Schema.decodeUnknownEffect(ResetTransactionSchema)(value).pipe(
			Effect.mapError(asCheckpointFailure),
		)
		const { dataDir, targets } = transaction
		if (!isAbsolute(dataDir) || resolve(dataDir) !== resolve(expectedDataDir))
			return yield* stateError("reset transaction data directory does not match its configured owner")
		if (
			new Set(targets).size !== targets.length ||
			Arr.join(Arr.sort(targets, Order.String), "\0") !== Arr.join(targets, "\0")
		)
			return yield* stateError("reset transaction targets must be unique and sorted")
		return transaction
	})

const readResetTransaction = (dataDir: string): Effect.Effect<ResetTransaction | null, CheckpointFailure> => {
	const path = resetTransactionPath(dataDir)
	return orIfMissing(
		Effect.gen(function* () {
			yield* assertRealFile(path, "reset transaction")
			const raw = yield* readJsonFile(path)
			return yield* parseResetTransaction(raw, dataDir)
		}),
		null,
	)
}

const writeResetTransaction = (dataDir: string, transaction: ResetTransaction) =>
	fsCall(() => durableJson(resetTransactionPath(dataDir), transaction))

const assertResetTarget = (path: string, target: typeof ResetTarget.Type) =>
	target === "status"
		? assertRealFile(path, "reset target status")
		: assertRealDirectory(path, `reset target ${target}`)

/** The first reset target still present under `live`, if any. */
const reappearedTarget = (live: string, transaction: ResetTransaction) =>
	Arr.findFirst(transaction.targets, (target) => existsSync(join(live, target)))

const reconcileResetTransactionUnlocked = (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
): Effect.Effect<boolean, CheckpointFailure> =>
	Effect.gen(function* () {
		const found = yield* readResetTransaction(dataDir)
		if (!found) return false
		let transaction = found
		if (existsSync(restoreTransactionPath(dataDir)))
			return yield* stateError("reset and restore transactions both exist; refusing to choose one")
		const live = resolve(dataDir)
		if (existsSync(live)) yield* assertRealDirectory(live, "live data directory")

		if (transaction.phase === "intent") {
			yield* Effect.forEach(
				transaction.targets,
				(target) => {
					const path = join(live, target)
					if (!existsSync(path)) return Effect.void
					return Effect.gen(function* () {
						yield* assertResetTarget(path, target)
						yield* fsCall(() => rm(path, { recursive: target !== "status" }))
						yield* fsCall(() => syncDirectory(live))
						yield* fault(faults.afterResetEntryRemoval, target)
					})
				},
				{ discard: true },
			)
			transaction = { ...transaction, phase: "live-cleared" }
			yield* writeResetTransaction(dataDir, transaction)
			yield* fault(faults.afterResetLiveClearedRecord)
		}

		if (transaction.phase === "live-cleared") {
			const early = reappearedTarget(live, transaction)
			if (Option.isSome(early))
				return yield* stateError(
					`reset transaction target reappeared before marker removal: ${early.value}`,
				)
			const marker = storeMarkerPath(dataDir)
			if (existsSync(marker)) yield* fsCall(() => durableRemove(marker))
			yield* fault(faults.afterResetStoreMarkerRemoval)
			const openMarker = storeOpenMarkerPath(dataDir)
			if (existsSync(openMarker)) yield* fsCall(() => durableRemove(openMarker))
			yield* fault(faults.afterResetOpenMarkerRemoval)
			transaction = { ...transaction, phase: "markers-cleared" }
			yield* writeResetTransaction(dataDir, transaction)
			yield* fault(faults.afterResetMarkersClearedRecord)
		}

		const late = reappearedTarget(live, transaction)
		if (Option.isSome(late))
			return yield* stateError(`reset transaction target reappeared after deletion: ${late.value}`)
		yield* fsCall(() => durableRemove(resetTransactionPath(dataDir)))
		yield* fault(faults.afterResetTransactionRemoval)
		return true
	})

const beginResetTransactionUnlocked = (
	dataDir: string,
	operationId: CheckpointOperationId,
	faults: RestoreRecoveryFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		yield* assertCheckpointInfrastructureSafe(dataDir)
		const live = resolve(dataDir)
		const entries = existsSync(live)
			? yield* Effect.andThen(
					assertRealDirectory(live, "live data directory"),
					fsCall(() => readdir(live, { withFileTypes: true })),
				)
			: []
		const candidates = Arr.filter(entries, (entry) => entry.name !== "backups")
		const unknown = Arr.map(
			Arr.filter(candidates, (entry) => !RESETTABLE_LIVE_ENTRIES.has(entry.name)),
			(entry) => join(live, entry.name),
		)
		const targets = yield* Effect.forEach(
			Arr.filter(candidates, (entry) => RESETTABLE_LIVE_ENTRIES.has(entry.name)),
			(entry) => {
				const validType = entry.name === "status" ? entry.isFile() : entry.isDirectory()
				return !validType || entry.isSymbolicLink()
					? Effect.fail(
							stateError(
								`reset target has an unsafe chDB entry type: ${join(live, entry.name)}`,
							),
						)
					: syncCall(() => Schema.decodeUnknownSync(ResetTarget)(entry.name))
			},
		)
		if (unknown.length > 0)
			return yield* stateError(
				`unrecognized data-directory entries were preserved; refusing reset: ${Arr.join(Arr.sort(unknown, Order.String), ", ")}`,
			)
		const createdAt = yield* nowIso
		const transaction: ResetTransaction = {
			formatVersion: 1,
			operationId,
			dataDir: live,
			targets: Arr.sort(targets, Order.String),
			phase: "intent",
			createdAt,
		}
		yield* writeResetTransaction(dataDir, transaction)
		yield* fault(faults.afterResetIntent)
		yield* reconcileResetTransactionUnlocked(dataDir, faults)
	})

const parseRestoreTransaction = (value: unknown): RestoreTransaction =>
	Schema.decodeUnknownSync(RestoreTransactionSchema)(value)

const readRestoreTransaction = (
	dataDir: string,
): Effect.Effect<RestoreTransaction | null, CheckpointFailure> =>
	orIfMissing(
		Effect.gen(function* () {
			yield* assertRealFile(restoreTransactionPath(dataDir), "restore transaction")
			const raw = yield* readJsonFile(restoreTransactionPath(dataDir))
			return yield* syncCall(() => parseRestoreTransaction(raw))
		}),
		null,
	)

const writeRestoreTransaction = (dataDir: string, transaction: RestoreTransaction) =>
	fsCall(() => durableJson(restoreTransactionPath(dataDir), transaction))

const restoreReadyPath = (dataDir: string, operationId: CheckpointOperationId): string =>
	join(restoreDataPath(dataDir, operationId), ".maple-restore-ready.json")

/** Whether the ready marker at `path` names this transaction; any read or decode failure is a mismatch. */
const readyMarkerMatches = (path: string, transaction: RestoreTransaction): Effect.Effect<boolean | null> =>
	Effect.gen(function* () {
		const info = yield* syncCall(() => lstatSync(path))
		if (info.isSymbolicLink() || !info.isFile()) return false
		const parsed = yield* syncCall(() =>
			Schema.decodeUnknownSync(RestoreReadySchema)(decodeJsonSync(readFileSync(path, "utf8"))),
		)
		return parsed.operationId === transaction.operationId &&
			parsed.checkpointId === transaction.checkpointId
			? true
			: null
	}).pipe(Effect.orElseSucceed(() => false))

const readyIdentityMatches = (dataDir: string, transaction: RestoreTransaction): Effect.Effect<boolean> =>
	Effect.map(
		Effect.reduce(
			Arr.filter(
				[
					restoreReadyPath(dataDir, transaction.operationId),
					join(resolve(dataDir), ".maple-restore-ready.json"),
				],
				existsSync,
			),
			(): boolean | null => null,
			// The first marker that matches or is unreadable decides; a foreign one defers to the next.
			(decided, path) =>
				decided !== null ? Effect.succeed(decided) : readyMarkerMatches(path, transaction),
		),
		(decided) => decided === true,
	)

const finalizeRestoreMarkers = (
	dataDir: string,
	transaction: RestoreTransaction,
	faults: RestoreRecoveryFaults = {},
): Effect.Effect<RestoreTransaction, CheckpointFailure> =>
	Effect.gen(function* () {
		if (!(yield* readyIdentityMatches(dataDir, transaction)))
			return yield* stateError(
				"restored live store identity is missing or does not match the transaction",
			)
		const now = yield* nowIso
		yield* fsCall(() =>
			writeStoreMarkerDurable(dataDir, MAPLE_VERSION, now, SCHEMA_FINGERPRINT, {
				schemaVersion: CURRENT_LOCAL_SCHEMA.version,
				schemaDigest: CURRENT_LOCAL_SCHEMA.digest,
			}),
		)
		yield* fault(faults.afterStoreMarkerWrite)
		yield* fsCall(() => markStoreClosedDurable(dataDir))
		yield* fault(faults.afterOpenMarkerRemoval)
		const committed: RestoreTransaction = { ...transaction, phase: "markers-committed" }
		yield* writeRestoreTransaction(dataDir, committed)
		yield* fault(faults.afterMarkersCommittedRecord)
		return committed
	})

const completeRestoreTransaction = (
	dataDir: string,
	transaction: RestoreTransaction,
	faults: RestoreRecoveryFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const readyPath = join(resolve(dataDir), ".maple-restore-ready.json")
		if (existsSync(readyPath)) yield* fsCall(() => durableRemove(readyPath))
		yield* fault(faults.afterReadyMarkerRemoval)
		const root = restoreRootPath(dataDir, transaction.operationId)
		if (existsSync(root)) {
			yield* fsCall(() => rm(root, { recursive: true }))
			yield* fsCall(() => syncDirectory(dirname(root)))
		}
		yield* fault(faults.afterRestoreRootRemoval)
		yield* fsCall(() => durableRemove(restoreTransactionPath(dataDir)))
	})

/** Carry the registry from the quarantined old store into the restored live
 * one by rename (same parent, so same filesystem). Idempotent by topology. */
const moveRegistryIntoRestoredLive = (
	dataDir: string,
	quarantine: string,
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const from = join(quarantine, "backups")
		const to = checkpointRoot(dataDir)
		const fromExists = existsSync(from)
		const toExists = existsSync(to)
		if (toExists && !fromExists) return yield* assertRealDirectory(to, "restored checkpoint registry")
		if (fromExists && toExists)
			return yield* stateError(
				`checkpoint registry exists in both the old and the restored store: ${from}, ${to}`,
			)
		if (!fromExists) return yield* stateError(`the old store's checkpoint registry is missing: ${from}`)
		yield* assertRealDirectory(from, "quarantined checkpoint registry")
		yield* fsCall(() => durableRename(from, to))
	})

/** No transaction: refuse restore-shaped debris whose ownership nothing records. */
const refuseRestoreDebris = (dataDir: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const parent = dirname(resolve(dataDir))
		const prefix = `${basename(resolve(dataDir))}.restore-`
		const names = yield* orIfMissing(
			fsCall(() => readdir(parent)),
			null,
		)
		if (names === null) return
		const debris = Arr.map(
			Arr.filter(
				names,
				(name) =>
					(Str.startsWith(prefix)(name) && !Str.includes(".quarantine-")(name)) ||
					name === `${basename(resolve(dataDir))}.restore-transaction.json`,
			),
			(name) => join(parent, name),
		)
		if (debris.length > 0)
			return yield* stateError(
				`restore-like paths exist without a valid transaction; refusing to infer ownership: ${Arr.join(debris, ", ")}`,
			)
	})

const reconcileRestoreTransactionUnlocked = (
	dataDir: string,
	faults: RestoreRecoveryFaults = {},
): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		if (existsSync(resolve(dataDir))) yield* assertRealDirectory(resolve(dataDir), "live data directory")
		const found = yield* readRestoreTransaction(dataDir)
		if (!found) return yield* refuseRestoreDebris(dataDir)
		let transaction = found
		const live = resolve(dataDir)
		const restoreRoot = restoreRootPath(dataDir, transaction.operationId)
		const restoreData = restoreDataPath(dataDir, transaction.operationId)
		const quarantine = restoreQuarantinePath(dataDir, transaction.operationId, transaction.quarantineId)
		const liveExists = existsSync(live)
		const restoreExists = existsSync(restoreData)
		const quarantineExists = existsSync(quarantine)
		if (liveExists) yield* assertRealDirectory(live, "live data directory")
		if (existsSync(restoreRoot)) yield* assertRealDirectory(restoreRoot, "restore root")
		if (restoreExists) yield* assertRealDirectory(restoreData, "restored data directory")
		if (quarantineExists) yield* assertRealDirectory(quarantine, "restore quarantine")

		if (transaction.phase === "intent") {
			if (!liveExists || quarantineExists)
				return yield* stateError(
					`ambiguous restore intent topology; live=${liveExists} restore=${restoreExists} quarantine=${quarantineExists}`,
				)
			if (existsSync(restoreRoot))
				yield* fsCall(() => durableRename(restoreRoot, `${restoreRoot}.quarantine-${randomUUID()}`))
			yield* fsCall(() =>
				durableRename(
					restoreTransactionPath(dataDir),
					`${restoreTransactionPath(dataDir)}.quarantine-${randomUUID()}`,
				),
			)
			return
		}

		if (transaction.phase === "restore-ready" && liveExists && restoreExists && !quarantineExists) {
			if (!(yield* readyIdentityMatches(dataDir, transaction)))
				return yield* stateError("restore-ready identity is missing or mismatched")
			yield* fsCall(() => durableRename(live, quarantine))
			yield* fault(faults.afterLiveQuarantineRename)
			transaction = { ...transaction, phase: "old-quarantined" }
			yield* writeRestoreTransaction(dataDir, transaction)
			yield* fault(faults.afterOldQuarantinedRecord)
		}

		if (
			(transaction.phase === "restore-ready" || transaction.phase === "old-quarantined") &&
			!existsSync(live) &&
			existsSync(restoreData) &&
			existsSync(quarantine)
		) {
			yield* fsCall(() => durableRename(restoreData, live))
			yield* fault(faults.afterRestoredLiveRename)
			transaction = { ...transaction, phase: "new-live" }
			yield* writeRestoreTransaction(dataDir, transaction)
			yield* fault(faults.afterNewLiveRecord)
		}

		if (
			(transaction.phase === "old-quarantined" || transaction.phase === "new-live") &&
			existsSync(live) &&
			!existsSync(restoreData) &&
			existsSync(quarantine)
		) {
			if (transaction.registry === "moved") yield* moveRegistryIntoRestoredLive(dataDir, quarantine)
			transaction = yield* finalizeRestoreMarkers(
				dataDir,
				{ ...transaction, phase: "new-live" },
				faults,
			)
		}

		if (transaction.phase === "markers-committed" && existsSync(live) && existsSync(quarantine))
			return yield* completeRestoreTransaction(dataDir, transaction, faults)

		return yield* stateError(
			`restore transaction could not be reconciled safely; phase=${transaction.phase} live=${existsSync(live)} restore=${existsSync(restoreData)} quarantine=${existsSync(quarantine)}`,
		)
	})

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
		Effect.gen(function* () {
			const resetReconciled = yield* reconcileResetTransactionUnlocked(dataDir, faults)
			if (!resetReconciled) yield* reconcileRestoreTransactionUnlocked(dataDir, faults)
		}).pipe(Effect.mapError(recoveryError)),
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
			const resetReconciled = yield* reconcileResetTransactionUnlocked(dataDir, faults)
			// The interrupted reset pinned its checkpoints before it began.
			if (resetReconciled) return { preserved: [] }
			yield* reconcileRestoreTransactionUnlocked(dataDir)
			const preserved = yield* preserveCheckpointsAcrossReset(dataDir, operationId)
			yield* beginResetTransactionUnlocked(dataDir, operationId, faults)
			yield* Effect.annotateCurrentSpan("maple.checkpoint.preserved", preserved.length)
			return { preserved }
		}).pipe(Effect.mapError(resetError)),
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
		Effect.gen(function* () {
			yield* reconcileResetTransactionUnlocked(dataDir)
			yield* reconcileRestoreTransactionUnlocked(dataDir)
			const resolvedCheckpoint = yield* resolveCheckpointEffect(dataDir, selector)
			const restoreRoot = restoreRootPath(dataDir, operationId)
			const restoreData = restoreDataPath(dataDir, operationId)
			const quarantinePath = restoreQuarantinePath(dataDir, operationId, quarantineId)
			if (existsSync(restoreRoot) || existsSync(quarantinePath))
				return yield* stateError("restore or quarantine path already exists")
			const createdAt = yield* nowIso
			const intent: RestoreTransaction = {
				formatVersion: 1,
				operationId,
				checkpointId: resolvedCheckpoint.checkpointId,
				quarantineId,
				phase: "intent",
				createdAt,
				validation: null,
			}
			yield* writeRestoreTransaction(dataDir, intent)
			yield* fsCall(() => mkdir(restoreRoot, { mode: 0o700 }))
			const restored = yield* restoreResolvedInto(resolvedCheckpoint, restoreData)
			yield* syncCall(() => restored.db.close())
			// Do not publish a representation that only the restoring connection can
			// read. Re-exec Maple after close and require the persisted metadata to
			// load and produce the same counts in a wholly fresh chDB process.
			const validation = yield* validateRestoredDatabaseInFreshProcess(restoreData, restored.validation)
			if (!validationCountsMatch(resolvedCheckpoint.manifest.validation, validation))
				return yield* stateError("restored checkpoint counts do not match its signed manifest")
			// The registry is renamed across after the swap instead of copied here,
			// which kept a second full copy of every checkpoint.
			if (existsSync(join(restoreData, "backups")))
				return yield* stateError("restored store unexpectedly contains a checkpoint registry")
			yield* fsCall(() =>
				durableJson(restoreReadyPath(dataDir, operationId), {
					formatVersion: 1,
					operationId,
					checkpointId: resolvedCheckpoint.checkpointId,
				}),
			)
			yield* fsCall(() => syncTree(restoreData, { allowSymlinks: true }))
			yield* writeRestoreTransaction(dataDir, {
				...intent,
				phase: "restore-ready",
				validation,
				registry: "moved",
			})
			yield* reconcileRestoreTransactionUnlocked(dataDir)
			return {
				checkpointId: resolvedCheckpoint.checkpointId,
				quarantinePath,
				validation,
			}
		}).pipe(Effect.mapError(restoreError)),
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
const assertCheckpointRootSafeEffect = (dataDir: string): Effect.Effect<void, CheckpointFailure> =>
	Effect.gen(function* () {
		const root = checkpointRoot(dataDir)
		if (existsSync(root) && (yield* syncCall(() => lstatSync(root))).isSymbolicLink())
			return yield* stateError(`refusing symlink checkpoint root: ${root}`)
		if (basename(root) !== "backups") return yield* stateError("invalid checkpoint root")
	})

/** Synchronous form for callers outside Effect; throws the typed failure. */
export const assertCheckpointRootSafe = (dataDir: string): void =>
	Effect.runSync(assertCheckpointRootSafeEffect(dataDir))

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
