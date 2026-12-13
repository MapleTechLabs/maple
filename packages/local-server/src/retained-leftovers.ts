// Everything Maple moves aside instead of deleting: stores replaced by a
// restore, interrupted restores, migration rollback sources and abandoned
// targets, and checkpoint quarantine. None of it is ever removed on its own;
// `maple schema gc` lists it and removes it only with `--apply`.

import { existsSync, type Stats } from "node:fs"
import { lstat, readdir, readFile, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { Number as Num, Effect, Option, Schema, Array as Arr, Order, String as Str } from "effect"
import {
	checkpointQuarantineRoot,
	listPreservedCheckpointPins,
	resetTransactionPath,
	restoreTransactionPath,
	resolveCheckpointInRegistry,
	withMaintenanceLock,
	type CheckpointId,
	type CheckpointValidation,
} from "./checkpoints"
import { syncDirectory } from "./durable-files"
import { describeError } from "./store-errors"
import {
	migrationJournalPath,
	migrationRootPath,
	readMigrationJournalStructure,
} from "./local-store-migration-journal"

export type RetainedLeftoverKind =
	| "restore-replaced-store"
	| "restore-interrupted"
	| "restore-transaction"
	| "maintenance-lock"
	| "migration-source"
	| "migration-abandoned-target"
	| "migration-abandoned-journal"
	| "checkpoint-quarantine"

export interface RetainedLeftover {
	readonly kind: RetainedLeftoverKind
	readonly path: string
	readonly bytes: number
	readonly modifiedAt: string
	readonly entry: "directory" | "file"
}

export interface PreservedCheckpoint {
	readonly checkpointId: CheckpointId
	readonly pins: number
	readonly bytes: number
	readonly createdAt: string | null
	readonly validation: CheckpointValidation | null
}

export interface RetainedInventory {
	readonly dataDir: string
	readonly leftovers: ReadonlyArray<RetainedLeftover>
	readonly preserved: ReadonlyArray<PreservedCheckpoint>
	/** Why `--apply` would refuse right now, or null. */
	readonly blocker: string | null
	readonly notes: ReadonlyArray<string>
}

export class RetainedLeftoverError extends Schema.TaggedError<RetainedLeftoverError>()(
	"@maple/cli/RetainedLeftoverError",
	{ dataDir: Schema.String, message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const MIGRATION_ID = "[A-Za-z0-9._-]+"

const escapeRegExp = (value: string): string => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(value)

/** Only the provenance a leftover needs to be attributed to one data dir. */
const JournalProvenance = Schema.Struct({ sourceDataDir: Schema.String })
const decodeJournalProvenance = Schema.decodeUnknownOption(Schema.fromJsonString(JournalProvenance))

// Filesystem failures keep their own message: the CLI prints it as is.
const failure =
	(dataDir: string) =>
	(cause: unknown): RetainedLeftoverError =>
		new RetainedLeftoverError({ dataDir, message: describeError(cause), cause })

const io = <A>(dataDir: string, run: () => Promise<A>): Effect.Effect<A, RetainedLeftoverError> =>
	Effect.tryPromise({ try: run, catch: failure(dataDir) })

const statOf = (dataDir: string, path: string): Effect.Effect<Stats, RetainedLeftoverError> =>
	io(dataDir, () => lstat(path))

const sortedNames = (dataDir: string, path: string) =>
	io(dataDir, () => readdir(path)).pipe(Effect.map(Arr.sort(Order.String)))

const belongsTo = (journalPath: string, dataDir: string): Effect.Effect<boolean, RetainedLeftoverError> =>
	Effect.gen(function* () {
		if (!existsSync(journalPath)) return false
		const info = yield* statOf(dataDir, journalPath)
		if (info.isSymbolicLink() || !info.isFile()) return false
		const text = yield* io(dataDir, () => readFile(journalPath, "utf8"))
		const provenance = decodeJournalProvenance(text)
		return Option.isSome(provenance) && resolve(provenance.value.sourceDataDir) === dataDir
	})

/** Bytes on disk without following links; a chDB store holds internal symlinks. */
const treeBytes = (dataDir: string, path: string): Effect.Effect<number, RetainedLeftoverError> =>
	statOf(dataDir, path).pipe(
		Effect.flatMap((info) => {
			if (info.isSymbolicLink()) return Effect.succeed(0)
			if (!info.isDirectory()) return Effect.succeed(info.size)
			return io(dataDir, () => readdir(path)).pipe(
				Effect.flatMap((entries) =>
					Effect.forEach(entries, (entry) => treeBytes(dataDir, join(path, entry))),
				),
				Effect.map(Arr.reduce(0, (total, bytes) => Num.sum(total, bytes))),
			)
		}),
	)

const leftover = (
	dataDir: string,
	kind: RetainedLeftoverKind,
	path: string,
): Effect.Effect<Option.Option<RetainedLeftover>, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const info = yield* statOf(dataDir, path)
		if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) return Option.none()
		return Option.some({
			kind,
			path,
			bytes: yield* treeBytes(dataDir, path),
			modifiedAt: info.mtime.toISOString(),
			entry: info.isDirectory() ? ("directory" as const) : ("file" as const),
		})
	})

/** Every entry of `names` that `pick` keeps, in order, as a listed leftover. */
const collect = <A>(
	names: ReadonlyArray<A>,
	pick: (name: A) => Effect.Effect<Option.Option<RetainedLeftover>, RetainedLeftoverError>,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> =>
	Effect.forEach(names, pick).pipe(Effect.map(Arr.getSomes))

const siblingLeftovers = (
	dataDir: string,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> => {
	const parent = dirname(dataDir)
	if (!existsSync(parent)) return Effect.succeed([])
	const base = escapeRegExp(basename(dataDir))
	const patterns: ReadonlyArray<readonly [RetainedLeftoverKind, RegExp]> = [
		["restore-replaced-store", new RegExp(`^${base}\\.quarantine-${UUID}-${UUID}$`, "i")],
		["restore-interrupted", new RegExp(`^${base}\\.restore-${UUID}\\.quarantine-${UUID}$`, "i")],
		[
			"restore-transaction",
			new RegExp(`^${base}\\.restore-transaction\\.json\\.quarantine-${UUID}$`, "i"),
		],
		["maintenance-lock", new RegExp(`^${base}\\.maple-maintenance-lock\\.quarantine-${UUID}$`, "i")],
	]
	return sortedNames(dataDir, parent).pipe(
		Effect.flatMap((names) =>
			collect(names, (name) => {
				const match = Arr.findFirst(patterns, ([, pattern]) => pattern.test(name))
				return Option.isNone(match)
					? Effect.succeedNone
					: leftover(dataDir, match.value[0], join(parent, name))
			}),
		),
	)
}

const migrationLeftovers = (
	dataDir: string,
	activeMigrationId: string | null,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const migrationsRoot = dirname(migrationRootPath(dataDir, "retained"))
		const completed = new RegExp(`^${MIGRATION_ID}$`)
		const abandoned = new RegExp(`^${MIGRATION_ID}\\.abandoned-${UUID}$`, "i")
		const roots =
			existsSync(migrationsRoot) && (yield* statOf(dataDir, migrationsRoot)).isDirectory()
				? yield* sortedNames(dataDir, migrationsRoot).pipe(
						Effect.flatMap((names) =>
							collect(names, (name) =>
								Effect.gen(function* () {
									const root = join(migrationsRoot, name)
									if (abandoned.test(name)) {
										if (!(yield* belongsTo(join(root, "journal.json"), dataDir)))
											return Option.none()
										return yield* leftover(dataDir, "migration-abandoned-target", root)
									}
									// The unfinished migration's root is live state, never a leftover.
									if (!completed.test(name) || name === activeMigrationId)
										return Option.none()
									const source = join(root, "source")
									if (
										!existsSync(source) ||
										!(yield* belongsTo(join(root, "journal.json"), dataDir))
									)
										return Option.none()
									return yield* leftover(dataDir, "migration-source", source)
								}),
							),
						),
					)
				: []
		const journalParent = dirname(migrationJournalPath(dataDir))
		const abandonedJournal = new RegExp(`^maple-store-migration-abandoned-${MIGRATION_ID}\\.json$`)
		const journals = existsSync(journalParent)
			? yield* sortedNames(dataDir, journalParent).pipe(
					Effect.flatMap((names) =>
						collect(
							Arr.filter(names, (name) => abandonedJournal.test(name)),
							(name) => {
								const path = join(journalParent, name)
								return belongsTo(path, dataDir).pipe(
									Effect.flatMap((owned) =>
										owned
											? leftover(dataDir, "migration-abandoned-journal", path)
											: Effect.succeedNone,
									),
								)
							},
						),
					),
				)
			: []
		return [...roots, ...journals]
	})

const checkpointQuarantineLeftovers = (
	dataDir: string,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const root = checkpointQuarantineRoot(dataDir)
		if (!existsSync(root)) return []
		const info = yield* statOf(dataDir, root)
		if (info.isSymbolicLink() || !info.isDirectory()) return []
		const names = yield* sortedNames(dataDir, root)
		return yield* collect(names, (name) => leftover(dataDir, "checkpoint-quarantine", join(root, name)))
	})

const preservedCheckpoints = (
	dataDir: string,
): Effect.Effect<ReadonlyArray<PreservedCheckpoint>, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const pins = yield* io(dataDir, () => listPreservedCheckpointPins(dataDir))
		const byCheckpoint = Arr.reduce(pins, new Map<CheckpointId, number>(), (counts, pin) =>
			counts.set(pin.checkpointId, Num.increment(counts.get(pin.checkpointId) ?? 0)),
		)
		return yield* Effect.forEach(byCheckpoint, ([checkpointId, count]) =>
			Effect.gen(function* () {
				const snapshot = join(resolve(dataDir), "backups", "snapshots", checkpointId)
				const resolved = existsSync(join(snapshot, "manifest.json"))
					? yield* io(dataDir, () => resolveCheckpointInRegistry(dataDir, checkpointId)).pipe(
							Effect.option,
						)
					: Option.none()
				return {
					checkpointId,
					pins: count,
					bytes: existsSync(snapshot) ? yield* treeBytes(dataDir, snapshot) : 0,
					createdAt: Option.isSome(resolved) ? resolved.value.manifest.createdAt : null,
					validation: Option.isSome(resolved) ? resolved.value.manifest.validation : null,
				}
			}),
		)
	})

const pendingBlocker = (dataDir: string): string | null =>
	existsSync(restoreTransactionPath(dataDir)) || existsSync(resetTransactionPath(dataDir))
		? "a checkpoint restore or reset is unfinished; run `maple start` once to reconcile it first"
		: null

/** List everything retained for `dataDir`. Read-only. */
export const listRetainedLeftovers = (
	dataDirInput: string,
): Effect.Effect<RetainedInventory, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const dataDir = resolve(dataDirInput)
		const journal = yield* io(dataDir, () => readMigrationJournalStructure(dataDir)).pipe(Effect.option)
		const notes = Option.isNone(journal)
			? ["the migration journal is unreadable, so migration leftovers are not listed"]
			: []
		const leftovers = [
			...(yield* siblingLeftovers(dataDir)),
			...(Option.isSome(journal)
				? yield* migrationLeftovers(dataDir, journal.value?.migrationId ?? null)
				: []),
			...(yield* checkpointQuarantineLeftovers(dataDir)),
		]
		return {
			dataDir,
			leftovers,
			preserved: yield* preservedCheckpoints(dataDir),
			blocker: pendingBlocker(dataDir),
			notes,
		}
	})

const pruneListed = (
	dataDir: string,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> =>
	Effect.gen(function* () {
		const inventory = yield* listRetainedLeftovers(dataDir)
		if (inventory.blocker !== null) {
			return yield* new RetainedLeftoverError({ dataDir, message: inventory.blocker })
		}
		yield* Effect.forEach(
			inventory.leftovers,
			(item) =>
				Effect.gen(function* () {
					const info = yield* statOf(dataDir, item.path)
					if (info.isSymbolicLink()) {
						return yield* new RetainedLeftoverError({
							dataDir,
							message: `refusing symlinked leftover: ${item.path}`,
						})
					}
					yield* io(dataDir, () => rm(item.path, { recursive: item.entry === "directory" }))
					yield* syncDirectory(dirname(item.path)).pipe(
						Effect.mapError(
							(error) =>
								new RetainedLeftoverError({
									dataDir,
									message: error.message,
									cause: error.cause,
								}),
						),
					)
				}),
			{ discard: true },
		)
		return inventory.leftovers
	})

/**
 * Remove every listed leftover under the maintenance lock, re-listing inside
 * it so nothing a concurrent operation just created is taken. Preserved
 * checkpoints are not touched here (see `releasePreservedCheckpoints`).
 */
export const pruneRetainedLeftovers = (
	dataDirInput: string,
	operationId: string,
): Effect.Effect<ReadonlyArray<RetainedLeftover>, RetainedLeftoverError> => {
	const dataDir = resolve(dataDirInput)
	// The maintenance lock is still a Promise API; the body runs once inside it.
	return Effect.tryPromise({
		try: () => withMaintenanceLock(dataDir, operationId, () => Effect.runPromise(pruneListed(dataDir))),
		catch: (cause) => (Schema.is(RetainedLeftoverError)(cause) ? cause : failure(dataDir)(cause)),
	})
}
