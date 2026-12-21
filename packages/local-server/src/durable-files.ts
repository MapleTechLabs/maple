import { randomUUID } from "node:crypto"
import { closeSync, constants, fsyncSync, openSync, renameSync, writeSync } from "node:fs"
import { access, chmod, lstat, mkdir, open, readdir, rename, rm, type FileHandle } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Effect, Schema } from "effect"
import { encodeJsonPretty } from "./json"
import { describeError, errnoCode } from "./store-errors"

export interface DurabilityFaults {
	readonly beforeFileSync?: (path: string) => void | Promise<void>
	readonly beforeRename?: (from: string, to: string) => void | Promise<void>
	readonly beforeDirectorySync?: (path: string) => void | Promise<void>
	readonly beforeRemove?: (path: string) => void | Promise<void>
	readonly afterRetirementIntent?: (path: string) => void | Promise<void>
	readonly afterRetirementRename?: (path: string) => void | Promise<void>
	readonly afterRetiredSnapshotRemoval?: (path: string) => void | Promise<void>
	readonly afterRetirementComplete?: (path: string) => void | Promise<void>
	readonly afterRetirementCleanupRename?: (path: string) => void | Promise<void>
	readonly afterRetirementCleanupRemoval?: (path: string) => void | Promise<void>
	readonly afterCompletedOperationPreserved?: (path: string) => void | Promise<void>
}

/**
 * A durable write, rename, or directory sync failed. `cause` holds the raw
 * syscall (or injected fault) error, so its errno code stays readable; a
 * refusal raised by these helpers themselves has no cause.
 */
export class DurableFileError extends Schema.TaggedError<DurableFileError>()("@maple/cli/DurableFileError", {
	path: Schema.String,
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

export const durableFileError =
	(path: string, action: string) =>
	(cause: unknown): DurableFileError =>
		new DurableFileError({
			path,
			message: `could not ${action} ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
			cause,
		})

/** Keeps the raw error's message verbatim: these failures surfaced unwrapped before. */
const rawFailure =
	(path: string) =>
	(cause: unknown): DurableFileError =>
		new DurableFileError({ path, message: describeError(cause), cause })

const attempt = <A>(path: string, run: () => Promise<A>): Effect.Effect<A, DurableFileError> =>
	Effect.tryPromise({ try: run, catch: rawFailure(path) })

const refuse = (path: string, message: string): Effect.Effect<never, DurableFileError> =>
	Effect.fail(new DurableFileError({ path, message, cause: undefined }))

const runFault = (path: string, hook: (() => void | Promise<void>) | undefined) =>
	hook === undefined ? Effect.void : attempt(path, () => Promise.resolve(hook()))

// APFS and the target Linux filesystems support directory fsync. Keep the
// fallback deliberately narrow for filesystems that explicitly report that
// the operation is unsupported; descriptor/type errors are programming bugs.
const unsupportedDirectorySyncCodes = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"])

export const isUnsupportedDirectorySyncError = (error: unknown): boolean => {
	const code = errnoCode(error)
	return code !== undefined && unsupportedDirectorySyncCodes.has(code)
}

export const ensurePrivateDirectory = (
	path: string,
	setMode: (path: string, mode: number) => Promise<void> = chmod,
): Effect.Effect<void, DurableFileError> =>
	ensureRealDirectory(path).pipe(
		Effect.andThen(
			attempt(path, () => setMode(path, 0o700)).pipe(
				// A bind mount or a dir pre-created by another uid: its mode is not ours
				// to set, but one already private to its owner and writable by us is fine.
				Effect.catchIf(
					(error) => errnoCode(error.cause) === "EPERM",
					(error) =>
						isWritableDirectory(path).pipe(
							Effect.flatMap((writable) => (writable ? Effect.void : Effect.fail(error))),
							Effect.andThen(attempt(path, () => lstat(path))),
							Effect.flatMap((info) => {
								const mode = info.mode & 0o777
								return (mode & 0o077) !== 0
									? Effect.fail(
											new DurableFileError({
												path,
												message: `cannot chmod ${path} to 0700 and its mode ${mode.toString(8)} lets group/other access it; restrict it to its owner`,
												cause: error.cause,
											}),
										)
									: Effect.sync(() => warnUnhardenedDirectory(path))
							}),
						),
				),
			),
		),
	)

const isWritableDirectory = (path: string): Effect.Effect<boolean> =>
	attempt(path, () => access(path, constants.W_OK | constants.X_OK)).pipe(
		Effect.as(true),
		Effect.orElseSucceed(() => false),
	)

const warnedDirectories = new Set<string>()
const warnUnhardenedDirectory = (path: string): void => {
	if (warnedDirectories.has(path)) return
	warnedDirectories.add(path)
	process.emitWarning(
		`cannot chmod ${path} to 0700 (owned by another user); continuing, it is already owner-only`,
	)
}

/** Like {@link ensurePrivateDirectory}, but an already-existing directory keeps
 * its mode. `durableWrite` targets sit beside caller-chosen paths (markers and
 * journals next to an arbitrary `--data-dir`), so hardening the parent would
 * chmod e.g. `/var/lib` to 0700 and break every other service under it. Only
 * a directory this call creates gets 0700. */
export const ensureParentDirectory = (path: string): Effect.Effect<void, DurableFileError> =>
	ensureRealDirectory(path).pipe(
		Effect.flatMap((existed) => (existed ? Effect.void : attempt(path, () => chmod(path, 0o700)))),
	)

/** Succeeds with whether the directory already existed. */
const ensureRealDirectory = (path: string): Effect.Effect<boolean, DurableFileError> =>
	Effect.gen(function* () {
		const before = yield* attempt(path, () => lstat(path)).pipe(
			Effect.catchIf(
				(error) => errnoCode(error.cause) === "ENOENT",
				() => Effect.succeed(null),
			),
		)
		if (before?.isSymbolicLink()) return yield* refuse(path, `refusing symlink directory: ${path}`)
		if (before && !before.isDirectory())
			return yield* refuse(path, `refusing non-directory path: ${path}`)
		yield* attempt(path, () => mkdir(path, { recursive: true, mode: 0o700 }))
		const after = yield* attempt(path, () => lstat(path))
		if (after.isSymbolicLink() || !after.isDirectory()) {
			return yield* refuse(path, `private directory is not a real directory: ${path}`)
		}
		return before !== null
	})

const closeQuietly = (handle: FileHandle): Effect.Effect<void> =>
	attempt("", () => handle.close()).pipe(Effect.ignore)

const removeQuietly = (path: string): Effect.Effect<void> =>
	attempt(path, () => rm(path, { force: true })).pipe(Effect.ignore)

export const syncDirectory = (
	path: string,
	faults: DurabilityFaults = {},
): Effect.Effect<void, DurableFileError> =>
	runFault(path, faults.beforeDirectorySync && (() => faults.beforeDirectorySync?.(path))).pipe(
		Effect.andThen(
			Effect.acquireUseRelease(
				attempt(path, () => open(path, constants.O_RDONLY)),
				(handle) => attempt(path, () => handle.sync()),
				(handle) => Effect.promise(() => handle.close()),
			).pipe(
				Effect.catchIf(
					(error) => isUnsupportedDirectorySyncError(error.cause),
					() => Effect.void,
				),
			),
		),
	)

export const durableWrite = (
	path: string,
	bytes: string | Uint8Array,
	faults: DurabilityFaults = {},
): Effect.Effect<void, DurableFileError> =>
	Effect.gen(function* () {
		const parent = dirname(path)
		yield* ensureParentDirectory(parent)
		const temporary = join(parent, `.${randomUUID()}.tmp`)
		const handle = yield* attempt(temporary, () =>
			open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600),
		)
		yield* attempt(temporary, () => handle.writeFile(bytes)).pipe(
			Effect.andThen(runFault(path, faults.beforeFileSync && (() => faults.beforeFileSync?.(path)))),
			Effect.andThen(attempt(temporary, () => handle.sync())),
			Effect.tapError(() => closeQuietly(handle).pipe(Effect.andThen(removeQuietly(temporary)))),
		)
		yield* attempt(temporary, () => handle.close())
		yield* runFault(
			temporary,
			faults.beforeRename && (() => faults.beforeRename?.(temporary, path)),
		).pipe(
			Effect.andThen(attempt(path, () => rename(temporary, path))),
			Effect.andThen(syncDirectory(parent, faults)),
			Effect.tapError(() => removeQuietly(temporary)),
		)
	})

export const durableJson = (
	path: string,
	value: unknown,
	faults: DurabilityFaults = {},
): Effect.Effect<void, DurableFileError> =>
	Effect.try({ try: () => `${encodeJsonPretty(value)}\n`, catch: rawFailure(path) }).pipe(
		Effect.flatMap((text) => durableWrite(path, text, faults)),
	)

export const durableRemove = (
	path: string,
	faults: DurabilityFaults = {},
): Effect.Effect<void, DurableFileError> =>
	runFault(path, faults.beforeRemove && (() => faults.beforeRemove?.(path))).pipe(
		Effect.andThen(attempt(path, () => rm(path, { force: true }))),
		Effect.andThen(syncDirectory(dirname(path), faults)),
	)

export const durableRename = (
	from: string,
	to: string,
	faults: DurabilityFaults = {},
): Effect.Effect<void, DurableFileError> =>
	runFault(from, faults.beforeRename && (() => faults.beforeRename?.(from, to))).pipe(
		Effect.andThen(attempt(from, () => rename(from, to))),
		Effect.andThen(syncDirectory(dirname(from), faults)),
		Effect.andThen(dirname(to) !== dirname(from) ? syncDirectory(dirname(to), faults) : Effect.void),
	)

const syncDirectoryNow = (path: string): Effect.Effect<void, DurableFileError> =>
	Effect.acquireUseRelease(
		Effect.try({ try: () => openSync(path, constants.O_RDONLY), catch: durableFileError(path, "open") }),
		(fd) => Effect.try({ try: () => fsyncSync(fd), catch: durableFileError(path, "fsync") }),
		(fd) => Effect.sync(() => closeSync(fd)),
	).pipe(
		Effect.catchIf(
			(error) => isUnsupportedDirectorySyncError(error.cause),
			() => Effect.void,
		),
	)

/**
 * Synchronous create-or-truncate whose bytes and directory entry are fsynced
 * before it returns, for callers that cannot await (the chDB open path). The
 * target's existence is the signal, so no temp-file rename is needed.
 */
export const durableWriteFileSync = (path: string, bytes: string): void =>
	Effect.runSync(
		Effect.acquireUseRelease(
			Effect.try({ try: () => openSync(path, "w", 0o600), catch: durableFileError(path, "open") }),
			(fd) =>
				Effect.try({
					try: () => {
						writeSync(fd, bytes)
						fsyncSync(fd)
					},
					catch: durableFileError(path, "write"),
				}),
			(fd) => Effect.sync(() => closeSync(fd)),
		).pipe(Effect.andThen(syncDirectoryNow(dirname(path)))),
	)

/** Synchronous {@link durableRename}; throws a {@link DurableFileError} on failure. */
export const durableRenameSync = (from: string, to: string): void =>
	Effect.runSync(
		Effect.try({ try: () => renameSync(from, to), catch: durableFileError(from, "rename") }).pipe(
			Effect.andThen(syncDirectoryNow(dirname(from))),
			Effect.andThen(dirname(to) === dirname(from) ? Effect.void : syncDirectoryNow(dirname(to))),
		),
	)

const syncFile = (path: string): Effect.Effect<void, DurableFileError> =>
	Effect.acquireUseRelease(
		attempt(path, () => open(path, constants.O_RDONLY)),
		(handle) => attempt(path, () => handle.sync()),
		(handle) => Effect.promise(() => handle.close()),
	)

export const syncTree = (
	path: string,
	options: { readonly allowSymlinks?: boolean } = {},
): Effect.Effect<void, DurableFileError> =>
	attempt(path, () => readdir(path, { withFileTypes: true })).pipe(
		Effect.flatMap((entries) =>
			Effect.forEach(
				entries,
				(entry): Effect.Effect<void, DurableFileError> => {
					const child = join(path, entry.name)
					if (entry.isDirectory()) return syncTree(child, options)
					if (entry.isFile()) return syncFile(child)
					// A closed chDB store contains engine-managed symlinks. Do not
					// follow them; syncing this directory below durably records the link.
					if (entry.isSymbolicLink() && options.allowSymlinks) return Effect.void
					return refuse(child, `refusing to sync non-file checkpoint entry at ${child}`)
				},
				{ discard: true },
			),
		),
		Effect.andThen(syncDirectory(path)),
	)

// Promise edge for modules not yet on Effect (checkpoints, local store
// migrations, the eventing control store). They reject with the raw syscall
// error, exactly as these helpers did before they moved to Effect.
export const runDurablePromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
	Effect.runPromise(
		effect.pipe(
			Effect.mapError((error) =>
				Schema.is(DurableFileError)(error) && error.cause !== undefined ? error.cause : error,
			),
		),
	)

export const ensurePrivateDirectoryPromise = (path: string): Promise<void> =>
	runDurablePromise(ensurePrivateDirectory(path))
export const durableWritePromise = (
	path: string,
	bytes: string | Uint8Array,
	faults?: DurabilityFaults,
): Promise<void> => runDurablePromise(durableWrite(path, bytes, faults))
export const durableJsonPromise = (path: string, value: unknown, faults?: DurabilityFaults): Promise<void> =>
	runDurablePromise(durableJson(path, value, faults))
export const durableRenamePromise = (from: string, to: string, faults?: DurabilityFaults): Promise<void> =>
	runDurablePromise(durableRename(from, to, faults))
export const syncTreePromise = (
	path: string,
	options?: { readonly allowSymlinks?: boolean },
): Promise<void> => runDurablePromise(syncTree(path, options))
export const durableRemovePromise = (path: string, faults?: DurabilityFaults): Promise<void> =>
	runDurablePromise(durableRemove(path, faults))
export const syncDirectoryPromise = (path: string, faults?: DurabilityFaults): Promise<void> =>
	runDurablePromise(syncDirectory(path, faults))
