/**
 * Carrying a repository's mirror across container sleeps.
 *
 * A container's disk goes when it sleeps, so without this every cold container re-clones the
 * whole history. The mirror is archived to R2 through the Sandbox SDK's `DirectoryBackup`, the record
 * kept in the Sandbox Durable Object's own storage (one object per repository per organization,
 * and it outlives the container), and a cold container restores it before its first clone: the
 * clone script then copies the seed into place and fetches only what changed since.
 *
 * Kept apart from `worker.ts`, like `checkout.ts`, so it runs without a Workers runtime: the
 * Durable Object arrives as a {@link MirrorBackupHost}.
 */
import { SANDBOX_MIRROR_DIR, SANDBOX_SEED_DIR, SANDBOX_SNAPSHOT_DIR, shellQuote } from "@maple/domain/sandbox"
import { Number as Num, Duration, Effect, Option, Schema, String as Str } from "effect"
import { snapshotScript } from "./checkout"

/** Where the latest backup's handle lives in the Durable Object's storage. */
export const MIRROR_BACKUP_KEY = "maple:mirror-backup"

/**
 * How stale a backup may get before the next ready checkout replaces it. A restore fetches
 * everything since, so this bounds that fetch; archiving more often only spends container CPU.
 */
export const MIRROR_BACKUP_REFRESH = Duration.hours(24)

/** The bound on a restore, which sits in the path of a clone. Past it the clone starts from scratch. */
export const MIRROR_RESTORE_TIMEOUT = Duration.seconds(30)

/** `DirectoryBackup`'s record: restoring needs all of it, since every restore checks the SHA-256. */
export const MirrorBackupRecord = Schema.Struct({
	id: Schema.String,
	dir: Schema.String,
	size: Schema.Finite,
	name: Schema.optionalKey(Schema.String),
	sha256: Schema.String,
	format: Schema.Literal("tar+zstd/1"),
})
export type MirrorBackupRecord = typeof MirrorBackupRecord.Type

export class StoredMirrorBackup extends Schema.Class<StoredMirrorBackup>("StoredMirrorBackup")({
	record: MirrorBackupRecord,
	createdAt: Schema.Finite,
}) {}

/**
 * Storage hands back whatever was written, possibly by an older deploy; decoded where it is read.
 * A Sandbox SDK 0.x handle (`{ id, createdAt }`) does not decode, so it reads as no backup.
 */
export const decodeStoredMirrorBackup = Schema.decodeUnknownOption(StoredMirrorBackup)

export class MirrorBackupError extends Schema.TaggedError<MirrorBackupError>()(
	"@maple/sandbox/MirrorBackupError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

/** One of the host's calls failed; `cause` is what the container, R2 or storage answered. */
export class MirrorHostCallError extends Schema.TaggedError<MirrorHostCallError>()(
	"@maple/sandbox/MirrorHostCallError",
	{ cause: Schema.Defect() },
) {}

type HostCall<A> = Effect.Effect<A, MirrorHostCallError>

/** The slice of the Sandbox Durable Object this module drives. */
export interface MirrorBackupHost {
	/** False when the Worker has no bucket or no R2 credentials: backups are off, clones still work. */
	readonly configured: boolean
	readonly exec: (command: string) => HostCall<{ readonly exitCode: number; readonly stderr: string }>
	readonly createBackup: (options: {
		readonly dir: string
		readonly name: string
	}) => HostCall<MirrorBackupRecord>
	/** `"gone"` when R2 no longer has the archive, or it no longer matches its record. */
	readonly restoreBackup: (record: MirrorBackupRecord, dir: string) => HostCall<"restored" | "gone">
	/** The latest backup's record from the Durable Object's storage, decoded. */
	readonly readBackup: HostCall<Option.Option<StoredMirrorBackup>>
	readonly writeBackup: (backup: StoredMirrorBackup) => HostCall<void>
	readonly forgetBackup: HostCall<void>
	readonly now: () => number
}

/** A host call, failing with what it was doing and why. */
const call = <A>(what: string, effect: HostCall<A>) =>
	Effect.mapError(
		effect,
		({ cause }) =>
			new MirrorBackupError({
				message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
				cause,
			}),
	)

const stored = (host: MirrorBackupHost) => call("read the backup record", host.readBackup)

export type RestoreOutcome = "unconfigured" | "none" | "present" | "restored" | "gone"

/**
 * Restore the latest mirror backup to the seed path, if this container has neither a mirror nor
 * a seed yet. The clone script does the rest; a failure here only costs a full fetch.
 */
export const restoreMirror = (host: MirrorBackupHost): Effect.Effect<RestoreOutcome, MirrorBackupError> =>
	Effect.gen(function* () {
		if (!host.configured) return "unconfigured"
		const backup = yield* stored(host)
		if (Option.isNone(backup)) return "none"
		const present = yield* call(
			"look for a mirror",
			host.exec(
				`test -d ${shellQuote(SANDBOX_MIRROR_DIR)}/objects || test -d ${shellQuote(SANDBOX_SEED_DIR)}/objects`,
			),
		)
		if (present.exitCode === 0) return "present"
		const restored = yield* call(
			"restore the mirror",
			host.restoreBackup(backup.value.record, SANDBOX_SEED_DIR),
		).pipe(
			Effect.timeoutOrElse({
				duration: MIRROR_RESTORE_TIMEOUT,
				orElse: () =>
					Effect.fail(
						new MirrorBackupError({
							message: `restoring the mirror took over ${Duration.toSeconds(MIRROR_RESTORE_TIMEOUT)}s`,
						}),
					),
			}),
		)
		if (restored === "restored") return "restored"
		// The bucket's lifecycle rule aged it out, or R2 lost it: forget it, or every cold container
		// would try again.
		yield* call("forget a missing backup", host.forgetBackup)
		return "gone"
	})

export type BackupOutcome = "unconfigured" | "fresh" | "no-mirror" | "created"

/**
 * Archive the mirror if the last archive is older than {@link MIRROR_BACKUP_REFRESH}.
 *
 * Archives a hard-link snapshot rather than the mirror itself, so a fetch that starts meanwhile
 * cannot leave a half-written ref or a lock file in the archive for a later restore to trip on.
 */
export const backupMirror = (host: MirrorBackupHost): Effect.Effect<BackupOutcome, MirrorBackupError> =>
	Effect.gen(function* () {
		if (!host.configured) return "unconfigured"
		const previous = yield* stored(host)
		if (
			Option.isSome(previous) &&
			Num.subtract(host.now(), previous.value.createdAt) < Duration.toMillis(MIRROR_BACKUP_REFRESH)
		)
			return "fresh"
		const snapshot = yield* call("snapshot the mirror", host.exec(snapshotScript()))
		if (snapshot.exitCode === 3) return "no-mirror"
		if (snapshot.exitCode !== 0)
			return yield* new MirrorBackupError({
				message: `snapshot the mirror: exit ${snapshot.exitCode}: ${Str.slice(0, 500)(Str.trim(snapshot.stderr))}`,
			})
		const createdAt = host.now()
		const record = yield* call(
			"archive the mirror",
			host.createBackup({ dir: SANDBOX_SNAPSHOT_DIR, name: "maple-mirror" }),
		).pipe(
			Effect.ensuring(
				call("remove the snapshot", host.exec(`rm -rf ${shellQuote(SANDBOX_SNAPSHOT_DIR)}`)).pipe(
					Effect.ignore,
				),
			),
		)
		yield* call(
			"store the backup record",
			host.writeBackup(new StoredMirrorBackup({ record, createdAt })),
		)
		return "created"
	})
