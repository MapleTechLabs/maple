// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
// Generic local-store migration coordinator.
//
// The coordinator owns process safety, journaling, chain progression, staging,
// and promotion. Transition-specific table names, transforms, verification,
// and recovery live in statically registered, typed migration modules.

import { randomUUID } from "node:crypto"
import { existsSync, statfsSync, type Stats } from "node:fs"
import { lstat, readdir, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { Number as Num, Cause, DateTime, Effect, Option, Schema, Array as Arr } from "effect"
import { Chdb } from "./chdb"
import { decodeJsonEachRow } from "./chdb-rows"
import {
	CURRENT_LOCAL_SCHEMA,
	LEGACY_LOCAL_SCHEMA,
	LOCAL_SCHEMA_SQL,
	identityLabel,
	type LocalSchemaIdentity,
} from "./schema-identity"
import { localSchemaIdentity } from "./local-schema-history"
import {
	checkStoreCompatible,
	ensureStoreMarkerDurablePromise as ensureStoreMarkerDurable,
	isStoreDirty,
	legacySidecarPath,
	markStoreClosedDurablePromise as markStoreClosedDurable,
	markStoreOpenDurablePromise as markStoreOpenDurable,
	ownsLegacySidecars,
	readMarker,
	serverPidPath,
	SERVER_PID_NAME,
	storeHasData,
	storeMarkerPath,
	storeOpenMarkerPath,
	type StoreMarker,
	type StoreMarkerV2,
} from "./store-version"
import {
	durableJsonPromise as durableJson,
	durableRenamePromise as durableRename,
	ensurePrivateDirectoryPromise as ensurePrivateDirectory,
	syncTreePromise as syncTree,
} from "./durable-files"
import { describeError, errnoCode, syscallError } from "./store-errors"
import { commandScope, mapleCommand } from "./maple-command"
import { livePidInFile } from "./process-liveness"
import { MAPLE_VERSION } from "./version"
import {
	assertJournalPaths,
	isMigrationIncomplete,
	type MigrationJournal,
	migrationHistoryPath,
	migrationJournalPath,
	migrationRootPath,
	readMigrationJournalStructureEffect,
	safeMigrationPath,
	sameSchemaIdentity,
} from "./local-store-migration-journal"
import { legacyToCurrentModule } from "./local-store-migrations/legacy-to-current"
import { stepModule } from "./local-store-migrations/step-executor"
import { LOCAL_STORE_STEPS } from "./local-store-migrations/steps"
import {
	asMigrationError,
	LocalStoreMigrationFailedError,
	migrationFailed,
	MigrationResolutionError,
	type MigrationError,
} from "./local-store-migrations/errors"
import type {
	AnyLocalStoreMigrationModule,
	LocalStoreMigration,
	MigrationDb,
	MigrationDbOptions,
	MigrationModuleContext,
	MigrationPhase,
	MigrationStepJournal,
} from "./local-store-migration-module"

export {
	type AnyLocalStoreMigrationModule,
	type LocalStoreMigration,
	type MigrationModuleContext,
	type MigrationPhase,
	type MigrationStepJournal,
} from "./local-store-migration-module"

export { legacyToCurrentModule } from "./local-store-migrations/legacy-to-current"
export {
	LocalStoreMigrationFailedError,
	MigrationResolutionError,
	type MigrationError,
	type MigrationResolutionErrorKind,
} from "./local-store-migrations/errors"

export interface MigrationPlan {
	readonly source: LocalSchemaIdentity
	readonly target: LocalSchemaIdentity
	readonly chain: ReadonlyArray<LocalStoreMigration>
	readonly operations: ReadonlyArray<LocalStoreMigration["operations"][number]>
	readonly dispositions: ReadonlyArray<LocalStoreMigration["dispositions"][number]>
	readonly requiresQuiescence: boolean
	readonly rollbackBoundary: string
	readonly checkpointDisposition: string
}

export interface MigrationResult {
	readonly migrationId: string
	readonly phase: MigrationPhase
	readonly cutoffAt: string
	readonly sourceRollbackDir: string
	readonly targetDataDir: string
	readonly completedSteps: number
	/** Kept for CLI/API compatibility; transition modules may expose a richer
	 * typed progress summary through their own progress state. */
	readonly copiedRows: Readonly<Record<string, number>>
}

const MODULE_HANDLERS = [
	"decodeState",
	"decodeProgress",
	"preflight",
	"prepareTarget",
	"apply",
	"verify",
	"recover",
] as const

/** The first registry rule `migration` breaks, given the ids and source versions seen before it. */
const registryViolation = (
	migration: AnyLocalStoreMigrationModule,
	ids: ReadonlySet<string>,
	fromVersions: ReadonlySet<number>,
): string | undefined => {
	if (ids.has(migration.id)) return `duplicate local migration id: ${migration.id}`
	if (fromVersions.has(migration.from.version))
		return `ambiguous local migration path from schema version ${migration.from.version}`
	if (!Number.isInteger(migration.moduleVersion) || migration.moduleVersion < 1)
		return `migration ${migration.id} has an invalid module version`
	if (!Number.isInteger(migration.from.version) || !Number.isInteger(migration.to.version))
		return `migration ${migration.id} has a non-integer schema version`
	if (migration.to.version <= migration.from.version)
		return `migration ${migration.id} is not a forward migration`
	if (migration.operations.length === 0) return `migration ${migration.id} has no operations`
	if (Arr.some(MODULE_HANDLERS, (handler) => typeof migration[handler] !== "function"))
		return `migration ${migration.id} is missing a module handler`
	return undefined
}

export const validateMigrationRegistry = (
	registry: ReadonlyArray<AnyLocalStoreMigrationModule>,
): Effect.Effect<ReadonlyArray<AnyLocalStoreMigrationModule>, LocalStoreMigrationFailedError> =>
	Effect.as(
		Effect.reduce(
			registry,
			() => ({ ids: new Set<string>(), fromVersions: new Set<number>() }),
			(seen, migration) => {
				const violation = registryViolation(migration, seen.ids, seen.fromVersions)
				if (violation !== undefined) return Effect.fail(migrationFailed(violation))
				seen.ids.add(migration.id)
				seen.fromVersions.add(migration.from.version)
				return Effect.succeed(seen)
			},
		),
		registry,
	)

let registry: ReadonlyArray<AnyLocalStoreMigrationModule> | undefined

/**
 * v0 -> v1 is a hand-written module; every later edge is a row of `steps.ts`.
 * Built and validated on first use: each edge hashes its snapshots, which every
 * CLI command would otherwise pay at import. A registry that breaks its rules is
 * a bug in this build, so it surfaces as a defect.
 */
export const localStoreMigrations = (): ReadonlyArray<AnyLocalStoreMigrationModule> => {
	registry ??= Effect.runSync(
		// oxlint-disable-next-line maple/no-effect-or-die -- a registry that breaks its rules is a broken invariant of this build
		Effect.orDie(
			validateMigrationRegistry([legacyToCurrentModule, ...Arr.map(LOCAL_STORE_STEPS, stepModule)]),
		),
	)
	return registry
}

const resolutionError = (kind: MigrationResolutionError["kind"], message: string) =>
	new MigrationResolutionError({ kind, message })

export const identityFromMarker = (marker: StoreMarker): LocalSchemaIdentity | null => {
	if (marker.formatVersion === 2) {
		return {
			version: marker.schemaVersion,
			fingerprint: marker.schema,
			digest: marker.schemaDigest,
			chdb: marker.chdb,
		}
	}
	if (marker.schema === LEGACY_LOCAL_SCHEMA.fingerprint)
		return { ...LEGACY_LOCAL_SCHEMA, chdb: marker.chdb }
	const v1 = localSchemaIdentity(1)
	if (marker.schema === v1.fingerprint) return { ...v1, chdb: marker.chdb }
	return null
}

/** Walks the registry from `source` to `target`, one edge per schema version. */
const walkChain = (
	source: LocalSchemaIdentity,
	target: LocalSchemaIdentity,
	byFrom: ReadonlyMap<number, AnyLocalStoreMigrationModule>,
	chain: ReadonlyArray<AnyLocalStoreMigrationModule>,
	visited: ReadonlySet<number>,
): Effect.Effect<
	{ readonly chain: ReadonlyArray<AnyLocalStoreMigrationModule>; readonly reached: LocalSchemaIdentity },
	MigrationResolutionError
> => {
	if (source.version >= target.version) return Effect.succeed({ chain, reached: source })
	if (visited.has(source.version))
		return Effect.fail(resolutionError("missing-path", "local migration registry contains a cycle"))
	const migration = byFrom.get(source.version)
	if (
		!migration ||
		migration.from.fingerprint !== source.fingerprint ||
		(migration.from.digest !== "" && source.digest !== "" && migration.from.digest !== source.digest)
	)
		return Effect.fail(
			resolutionError(
				"missing-path",
				`no registered local migration from schema ${identityLabel(source)} to v${target.version}`,
			),
		)
	return Effect.suspend(() =>
		walkChain(
			{ ...migration.to, chdb: target.chdb },
			target,
			byFrom,
			[...chain, migration],
			new Set([...visited, source.version]),
		),
	)
}

export const resolveMigrationChain = (
	source: LocalSchemaIdentity,
	target: LocalSchemaIdentity = CURRENT_LOCAL_SCHEMA,
	registry?: ReadonlyArray<AnyLocalStoreMigrationModule>,
): Effect.Effect<ReadonlyArray<AnyLocalStoreMigrationModule>, MigrationError> =>
	Effect.gen(function* () {
		if (source.chdb !== target.chdb && source.chdb !== "dev" && target.chdb !== "dev")
			return yield* resolutionError(
				"chdb-mismatch",
				`migration requires a version-matched chDB reader (store ${source.chdb}; build ${target.chdb})`,
			)
		if (source.version > target.version) {
			if (source.version > CURRENT_LOCAL_SCHEMA.version)
				return yield* resolutionError(
					"unknown-future-schema",
					`local store schema ${identityLabel(source)} is newer than this build's ${identityLabel(target)}`,
				)
			return yield* resolutionError(
				"unsupported-downgrade",
				`downgrading local schema ${identityLabel(source)} to ${identityLabel(target)} is unsupported`,
			)
		}
		if (source.version === target.version) {
			if (source.fingerprint === target.fingerprint && source.digest === target.digest) return []
			return yield* resolutionError(
				"unknown-schema",
				`schema version ${source.version} has an unknown fingerprint ${source.fingerprint || "<none>"}`,
			)
		}
		const modules = yield* validateMigrationRegistry(registry ?? localStoreMigrations())
		const byFrom = new Map(Arr.map(modules, (migration) => [migration.from.version, migration]))
		const { chain, reached } = yield* walkChain(source, target, byFrom, [], new Set())
		if (
			reached.version !== target.version ||
			reached.fingerprint !== target.fingerprint ||
			reached.digest !== target.digest
		)
			return yield* resolutionError(
				"missing-path",
				`registered migrations stop at ${identityLabel(reached)}; target is ${identityLabel(target)}`,
			)
		return chain
	})

const planFromChain = (
	source: LocalSchemaIdentity,
	target: LocalSchemaIdentity,
	chain: ReadonlyArray<AnyLocalStoreMigrationModule>,
	checkpointDisposition: string,
): MigrationPlan => {
	const operations = Arr.flatMap(chain, (migration) => migration.operations)
	return {
		source,
		target,
		chain,
		operations,
		dispositions: Arr.flatMap(chain, (migration) => migration.dispositions),
		requiresQuiescence: Arr.some(operations, (operation) => operation.requiresQuiescence),
		rollbackBoundary:
			"The retained source is a pre-cutover rollback point only; telemetry accepted after promotion is not present there.",
		checkpointDisposition,
	}
}

export const planMigration = (
	source: LocalSchemaIdentity,
	target = CURRENT_LOCAL_SCHEMA,
): Effect.Effect<MigrationPlan, MigrationError> =>
	Effect.map(resolveMigrationChain(source, target), (chain) =>
		planFromChain(
			source,
			target,
			chain,
			"Existing checkpoints remain with the retained legacy store and are not claimed restorable by the current binary; create a new checkpoint after promotion.",
		),
	)

export const formatMigrationPlan = (plan: MigrationPlan): string => {
	if (plan.chain.length === 0) return `schema is up to date (v${plan.target.version})\n`
	const lines = [
		`source schema: ${identityLabel(plan.source)}`,
		`target schema: ${identityLabel(plan.target)}`,
		`chDB: ${plan.target.chdb}`,
		`quiescence required: ${plan.requiresQuiescence ? "yes" : "no"}`,
		"migration chain:",
		...Arr.map(plan.chain, (migration) => `  - ${migration.id}: ${migration.description}`),
		"ordered operations:",
		...Arr.map(
			plan.operations,
			(operation) =>
				`  - ${operation.id}: ${operation.description}${operation.phase === undefined ? "" : ` [${operation.phase}]`}`,
		),
		"state dispositions:",
		...Arr.map(
			plan.dispositions,
			(entry) =>
				`  - ${entry.name}: ${entry.disposition}${entry.preservationInterval === undefined ? "" : ` [${entry.preservationInterval}]`} — ${entry.guarantee}`,
		),
		`checkpoint: ${plan.checkpointDisposition}`,
		`rollback: ${plan.rollbackBoundary}`,
	]
	return `${Arr.join(lines, "\n")}\n`
}

/** A promise-returning filesystem call; its error keeps its message and errno. */
const fsCall = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: syscallError })

/** A synchronous filesystem or chDB call inside the coordinator. */
const syncCall = <A>(run: () => A) => Effect.try({ try: run, catch: asMigrationError })

const lstatOrNull = (path: string): Effect.Effect<Stats | null, MigrationError> =>
	fsCall(() => lstat(path)).pipe(
		Effect.catchIf(
			(error) => errnoCode(error.cause) === "ENOENT",
			() => Effect.succeed(null),
		),
	)

/** Read a journal for resume or promotion. Unlike structural quarantine, this
 * path must bind every step to the executable module and decode its persisted
 * state before any lifecycle handler can run. */
export const readMigrationJournal = (
	dataDir: string,
): Effect.Effect<MigrationJournal | null, MigrationError> =>
	Effect.gen(function* () {
		const journal = yield* readMigrationJournalStructureEffect(dataDir)
		if (journal === null) return null
		yield* validateJournalModuleState(journal, localStoreMigrations()).pipe(
			Effect.mapError((error) =>
				migrationFailed(`cannot read local migration journal: ${describeError(error)}`),
			),
		)
		return journal
	})

const writeMigrationJournal = (dataDir: string, journal: MigrationJournal) =>
	fsCall(() => durableJson(migrationJournalPath(dataDir), journal))

const updateJournal = (dataDir: string, journal: MigrationJournal, update: Partial<MigrationJournal>) => {
	const next = { ...journal, ...update }
	return Effect.as(writeMigrationJournal(dataDir, next), next)
}

const archiveCompletedMigration = Effect.fnUntraced(function* (dataDir: string, journal: MigrationJournal) {
	if (journal.phase !== "promoted") return
	const canonical = migrationJournalPath(dataDir)
	if (!existsSync(canonical)) return
	const root = migrationRootPath(dataDir, journal.migrationId)
	yield* fsCall(() => ensurePrivateDirectory(root))
	const archive = migrationHistoryPath(dataDir, journal.migrationId)
	if (existsSync(archive))
		return yield* migrationFailed(`completed migration history already exists: ${archive}`)
	yield* fsCall(() => durableRename(canonical, archive))
})

export const localMigrationIsIncomplete = (dataDir: string): Effect.Effect<boolean, MigrationError> =>
	Effect.map(
		readMigrationJournal(dataDir),
		(journal) => journal !== null && isMigrationIncomplete(journal.phase),
	)

/** Explicit reset-only abandonment. Completed transactions are archived and
 * therefore cannot block a later migration. */
export const abandonLocalStoreMigration = (dataDir: string): Effect.Effect<string | null, MigrationError> =>
	Effect.gen(function* () {
		const path = migrationJournalPath(dataDir)
		const journal = yield* readMigrationJournal(dataDir)
		if (journal === null || !isMigrationIncomplete(journal.phase)) return null
		const info = yield* fsCall(() => lstat(path))
		if (info.isSymbolicLink() || !info.isFile())
			return yield* migrationFailed("migration journal must be a real file")
		const abandonedPath = join(
			dirname(path),
			`maple-store-migration-abandoned-${journal.migrationId}-${randomUUID()}.json`,
		)
		yield* fsCall(() => durableRename(path, abandonedPath))
		return abandonedPath
	})

const assertNoLiveServer = (dataDir: string): Effect.Effect<void, MigrationError> =>
	Effect.gen(function* () {
		const pidPaths = [
			serverPidPath(dataDir),
			...((yield* syncCall(() => ownsLegacySidecars(dataDir)))
				? [legacySidecarPath(dataDir, SERVER_PID_NAME)]
				: []),
		]
		yield* Effect.forEach(pidPaths, (path) =>
			Effect.flatMap(
				syncCall(() => livePidInFile(path)),
				(pid) =>
					pid === undefined
						? Effect.void
						: Effect.fail(
								migrationFailed(`maple is running (PID ${pid}); stop it before migrating`),
							),
			),
		)
	})

/** Total bytes on disk. A `string | number` because the setting that unquotes
 * 64-bit integers is not in force for every libchdb build this CLI supports. */
const DiskUsageRow = Schema.Struct({ bytes: Schema.Union([Schema.String, Schema.Number]) })

const decodeDiskUsageRows = decodeJsonEachRow(DiskUsageRow)

const MIN_MIGRATION_FREE_BYTES = Num.multiply(Num.multiply(128, 1024), 1024)

type MigrationStoreRole = "source" | "target"

interface MigrationSessionOptions extends MigrationDbOptions {
	readonly role?: MigrationStoreRole
}

const dirtyStoreRecovery = (dataDir: string) => {
	const scope = commandScope({ dataDir })
	return `Recover it with \`${mapleCommand("restore --yes", scope)}\` if it has a checkpoint, or \`${mapleCommand("start --reset", scope)}\` (this discards its live telemetry).`
}

/** The one way out when a migration died with the source open. */
const sourceDirtyRecovery = (dataDir: string) =>
	`Run \`${mapleCommand("schema abandon --yes", commandScope({ dataDir }))}\` to set the unfinished migration aside (the source is not touched). ${dirtyStoreRecovery(dataDir)}`

/** One chDB connection shared across a migration's queries. chDB allows a
 * single connection per process, so the session keeps at most one store open,
 * reusing it for consecutive same-dir queries and closing it before the other
 * side (or a bootstrap-requiring reopen) is served. Every open and close is
 * sentinel-managed: evidence is durable before chDB connects and cleared only after a clean close, so an
 * abrupt kill anywhere while a store is open leaves it dirty. A source
 * sentinel left behind is a hard stop; staged-target evidence can be
 * explicitly abandoned and rebuilt, but is never silently reopened. */
interface MigrationDbSession {
	readonly use: <A>(
		dataDir: string,
		fn: (db: MigrationDb) => Effect.Effect<A, MigrationError>,
		options?: MigrationSessionOptions,
	) => Effect.Effect<A, MigrationError>
	/** Close the live connection and clear its sentinel. If chDB's close throws,
	 * the sentinel stays behind so the store fails closed as dirty. */
	readonly close: Effect.Effect<void, MigrationError>
}

/** `storeDir` is the active store: a staged step can hold another directory open, and the hints name this one. */
const makeMigrationDbSession = (storeDir: string): MigrationDbSession => {
	let open: {
		readonly dataDir: string
		readonly db: Chdb
		readonly schemaSql: string
		readonly bootstrapSchema: boolean
	} | null = null

	const close = Effect.suspend(() => {
		const current = open
		if (current === null) return Effect.void
		open = null
		return syncCall(() => current.db.close()).pipe(
			Effect.andThen(fsCall(() => markStoreClosedDurable(current.dataDir))),
		)
	})

	const use = <A>(
		dataDir: string,
		fn: (db: MigrationDb) => Effect.Effect<A, MigrationError>,
		options: MigrationSessionOptions = {},
	): Effect.Effect<A, MigrationError> =>
		Effect.gen(function* () {
			const role = options.role ?? "source"
			const schemaSql = options.schemaSql ?? LOCAL_SCHEMA_SQL
			const bootstrapSchema = options.bootstrapSchema ?? false
			if (
				open !== null &&
				(open.dataDir !== dataDir ||
					(bootstrapSchema && !(open.bootstrapSchema && open.schemaSql === schemaSql)))
			) {
				yield* close
			}
			if (open === null) {
				const dirty = yield* syncCall(() => isStoreDirty(dataDir))
				if (dirty) {
					return yield* migrationFailed(
						`${role} store at ${dataDir} was not cleanly closed; refusing to reopen it during migration. ` +
							(role === "target"
								? `Run \`${mapleCommand("schema abandon --yes", commandScope({ dataDir: storeDir }))}\` to set the staged target aside, then \`${mapleCommand("schema migrate --yes", commandScope({ dataDir: storeDir }))}\` to rebuild it.`
								: sourceDirtyRecovery(storeDir)),
					)
				}
				yield* fsCall(() => markStoreOpenDurable(dataDir))
				const db = yield* syncCall(() => Chdb.open({ dataDir, schemaSql, bootstrapSchema }))
				// Raw tables expire whole days by TTL, and verification compares counts
				// taken in different opens; a TTL merge across UTC midnight would fail it.
				// Only TTL merges stop (inserts still need ordinary merges), and a merge
				// that meets expired rows keeps them while TTL merges are stopped.
				yield* syncCall(() => db.exec("SYSTEM STOP TTL MERGES"))
				open = { dataDir, db, schemaSql, bootstrapSchema }
			}
			return yield* fn(open.db)
		})

	return { use, close }
}

/** Bytes under `path`, refusing symlinks and special files; a missing path is empty. */
const treeBytes = (path: string): Effect.Effect<number, MigrationError> =>
	Effect.gen(function* () {
		const info = yield* lstatOrNull(path)
		if (info === null) return 0
		if (info.isSymbolicLink())
			return yield* migrationFailed(`refusing symlink in checkpoint tree: ${path}`)
		if (info.isFile()) return info.size
		if (!info.isDirectory()) return yield* migrationFailed(`unsupported checkpoint entry: ${path}`)
		const entries = yield* fsCall(() => readdir(path))
		return yield* Effect.reduce(
			entries,
			() => 0,
			(total, entry) => Effect.map(treeBytes(join(path, entry)), (bytes) => Num.sum(total, bytes)),
		)
	})

const ensureMigrationCapacity = Effect.fnUntraced(function* (dataDir: string, session: MigrationDbSession) {
	const rows = yield* session.use(
		dataDir,
		(db) =>
			syncCall(() =>
				decodeDiskUsageRows(
					db.query(
						"SELECT coalesce(sum(bytes_on_disk), 0) AS bytes FROM system.parts WHERE database = 'default' AND active = 1",
					),
				),
			),
		{ role: "source" },
	)
	const sourceBytes = Number(rows[0]?.bytes ?? 0)
	if (!Number.isFinite(sourceBytes) || sourceBytes < 0)
		return yield* migrationFailed("could not estimate source store size")
	const filesystem = yield* syncCall(() => statfsSync(dirname(resolve(dataDir))))
	const freeBytes = Num.multiply(filesystem.bavail, filesystem.bsize)
	const checkpointBytes = yield* treeBytes(join(resolve(dataDir), "backups"))
	const requiredBytes = Num.ReducerMax.combine(
		MIN_MIGRATION_FREE_BYTES,
		Num.sum(Num.multiply(sourceBytes, 2), checkpointBytes),
	)
	if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes)
		return yield* migrationFailed(
			`insufficient free space for a side-by-side migration (estimated source: ${Num.round(sourceBytes, 0)} bytes; checkpoints: ${Num.round(checkpointBytes, 0)} bytes; free: ${Num.round(freeBytes, 0)} bytes; required: ${Num.round(requiredBytes, 0)} bytes)`,
		)
})

const assertRealDirectory = (path: string, label: string) =>
	Effect.flatMap(
		fsCall(() => lstat(path)),
		(info) =>
			info.isSymbolicLink() || !info.isDirectory()
				? Effect.fail(migrationFailed(`${label} must be a real directory: ${path}`))
				: Effect.void,
	)

const assertRealFile = (path: string, label: string) =>
	Effect.flatMap(
		fsCall(() => lstat(path)),
		(info) =>
			info.isSymbolicLink() || !info.isFile()
				? Effect.fail(migrationFailed(`${label} must be a real file: ${path}`))
				: Effect.void,
	)

const assertSameFilesystemPromotion = Effect.fnUntraced(function* (
	dataDir: string,
	journal: MigrationJournal,
) {
	const source = yield* fsCall(() => stat(resolve(dataDir)))
	const targetParent = yield* fsCall(() => stat(dirname(resolve(journal.targetDataDir))))
	const sourceParent = yield* fsCall(() => stat(dirname(resolve(dataDir))))
	if (source.dev !== targetParent.dev || source.dev !== sourceParent.dev)
		return yield* migrationFailed(
			"side-by-side promotion would cross filesystems (EXDEV); keep the source and its migration root on the same filesystem and retry",
		)
})

const markerMatches = (
	marker: StoreMarker | null,
	identity: LocalSchemaIdentity,
	storeId: string,
	activation: "active" | "staging",
): marker is StoreMarkerV2 =>
	marker?.formatVersion === 2 &&
	marker.storeId === storeId &&
	marker.chdb === identity.chdb &&
	marker.schemaVersion === identity.version &&
	marker.schema === identity.fingerprint &&
	marker.schemaDigest === identity.digest &&
	marker.activation === activation

/** Why `marker` is not the source the journal recorded, if it is not. */
const journalSourceMarkerMismatch = (
	marker: StoreMarker | null,
	journal: MigrationJournal,
): string | undefined => {
	if (marker === null) return "unfinished local migration source marker is missing"
	if (marker.chdb !== journal.sourceChdb)
		return "unfinished local migration source marker has a different chDB identity"
	if (marker.formatVersion === 2)
		return marker.storeId !== journal.sourceStoreId ||
			marker.schemaVersion !== journal.sourceVersion ||
			marker.schema !== journal.sourceFingerprint ||
			marker.schemaDigest !== journal.sourceDigest ||
			marker.activation !== "active"
			? "unfinished local migration source marker does not match the journal"
			: undefined
	return marker.schema !== journal.sourceFingerprint
		? "unfinished local migration legacy source marker does not match the journal"
		: undefined
}

/** A migration root entry that must be a real directory when present. */
const optionalRealDirectory = Effect.fnUntraced(function* (path: string, message: string) {
	const info = yield* lstatOrNull(path)
	if (info !== null && (info.isSymbolicLink() || !info.isDirectory()))
		return yield* migrationFailed(message)
	return info
})

/** Abandon only the journal-owned staged target. The active source directory,
 * its marker, checkpoints, and any already-retained rollback data are never
 * renamed by this operation. Promotion-started transactions are deliberately
 * excluded because their filesystem state may already contain a cutover. */
export const abandonLocalStoreMigrationPreservingSource = (
	dataDir: string,
): Effect.Effect<string | null, MigrationError> => {
	const resolvedDataDir = resolve(dataDir)
	return assertNoLiveServer(resolvedDataDir).pipe(
		Effect.andThen(
			withMigrationMaintenanceLock(
				resolvedDataDir,
				randomUUID(),
				Effect.gen(function* () {
					const journalPath = migrationJournalPath(resolvedDataDir)
					const journal = yield* readMigrationJournalStructureEffect(resolvedDataDir)
					if (journal === null || !isMigrationIncomplete(journal.phase)) return null
					if (journal.phase === "promotion-started")
						return yield* migrationFailed(
							"cannot abandon a migration after promotion started; resume promotion or use the explicit store reset path after inspection",
						)
					yield* assertJournalPaths(resolvedDataDir, journal)
					yield* assertRealDirectory(resolvedDataDir, "active source data")
					yield* assertRealFile(storeMarkerPath(resolvedDataDir), "active source marker")
					// A dirty source is left exactly as it is: abandoning only sets the target
					// and journal aside, after which `maple start` offers its ordinary
					// dirty-store recovery. Refusing here left `--reset` as the only exit.
					const sourceMarker = yield* syncCall(() => readMarker(resolvedDataDir))
					const sourceMismatch = journalSourceMarkerMismatch(sourceMarker, journal)
					if (sourceMismatch !== undefined) return yield* migrationFailed(sourceMismatch)

					const root = migrationRootPath(resolvedDataDir, journal.migrationId)
					yield* optionalRealDirectory(root, "migration root must be a real directory")
					const sourceRoot = join(root, "source")
					if ((yield* lstatOrNull(sourceRoot)) !== null)
						return yield* migrationFailed(
							"migration already contains a retained source; promotion may have started, so refusing to guess",
						)
					const targetRoot = join(root, "target")
					const targetRootInfo = yield* optionalRealDirectory(
						targetRoot,
						"migration target root must be a real directory",
					)
					if (targetRootInfo) yield* assertRealDirectory(targetRoot, "migration target root")
					if (existsSync(journal.targetDataDir)) {
						yield* assertRealDirectory(journal.targetDataDir, "migration target data")
						const targetMarkerPath = storeMarkerPath(journal.targetDataDir)
						if (existsSync(targetMarkerPath)) {
							yield* assertRealFile(targetMarkerPath, "migration target marker")
							const targetMarker = yield* syncCall(() => readMarker(journal.targetDataDir))
							if (
								targetMarker === null ||
								!Arr.some(journal.chain, (step) =>
									markerMatches(targetMarker, step.to, journal.targetStoreId, "staging"),
								)
							)
								return yield* migrationFailed(
									"migration target marker does not match any journaled staged identity",
								)
						}
					}

					const migrationParent = dirname(root)
					yield* fsCall(() => ensurePrivateDirectory(migrationParent))
					const quarantineRoot = join(
						migrationParent,
						`${journal.migrationId}.abandoned-${randomUUID()}`,
					)
					yield* fsCall(() => ensurePrivateDirectory(quarantineRoot))
					const journalInfo = yield* fsCall(() => lstat(journalPath))
					if (journalInfo.isSymbolicLink() || !journalInfo.isFile())
						return yield* migrationFailed("migration journal must be a real file")
					if (targetRootInfo)
						yield* fsCall(() => durableRename(targetRoot, join(quarantineRoot, "target")))
					yield* fsCall(() => durableRename(journalPath, join(quarantineRoot, "journal.json")))
					return quarantineRoot
				}),
			),
		),
	)
}

const assertPromotionStoresClosed = (dataDir: string, journal: MigrationJournal) => {
	const open = Arr.findFirst(
		[
			dataDir,
			journal.targetDataDir,
			join(migrationRootPath(dataDir, journal.migrationId), "source", "data"),
		],
		(path) => existsSync(storeOpenMarkerPath(path)),
	)
	return Option.isSome(open)
		? Effect.fail(
				migrationFailed(`promotion found an open-store sentinel; refusing to move ${open.value}`),
			)
		: Effect.void
}

const migrationResult = (journal: MigrationJournal, dataDir: string): MigrationResult => ({
	migrationId: journal.migrationId,
	phase: journal.phase,
	cutoffAt: journal.cutoffAt,
	sourceRollbackDir: join(migrationRootPath(dataDir, journal.migrationId), "source", "data"),
	targetDataDir: resolve(dataDir),
	completedSteps: Arr.filter(journal.chain, (step) => step.status === "completed").length,
	copiedRows: {},
})

const archiveAndReturn = (dataDir: string, journal: MigrationJournal) =>
	Effect.as(archiveCompletedMigration(dataDir, journal), migrationResult(journal, dataDir))

export const promoteLocalStoreMigration = (
	dataDir: string,
	input: MigrationJournal,
): Effect.Effect<MigrationResult, MigrationError> =>
	Effect.gen(function* () {
		const root = migrationRootPath(dataDir, input.migrationId)
		const targetData = yield* safeMigrationPath(input.targetDataDir, root, "target data")
		const sourceRoot = join(root, "source")
		const sourceData = join(sourceRoot, "data")
		const activeData = resolve(dataDir)
		const activeMarker = storeMarkerPath(dataDir)
		const sourceMarker = storeMarkerPath(sourceData)
		const stagedMarker = storeMarkerPath(input.targetDataDir)
		yield* fsCall(() => ensurePrivateDirectory(root))
		yield* fsCall(() => ensurePrivateDirectory(sourceRoot))
		if (existsSync(join(root, "target")))
			yield* assertRealDirectory(join(root, "target"), "migration target root")
		yield* assertPromotionStoresClosed(dataDir, input)
		const journal = yield* updateJournal(dataDir, input, { phase: "promotion-started" })

		const validateTargetMarker = (
			marker: StoreMarker | null,
			activation: "active" | "staging",
		): Effect.Effect<StoreMarkerV2, LocalStoreMigrationFailedError> =>
			markerMatches(marker, Arr.lastNonEmpty(journal.chain).to, journal.targetStoreId, activation)
				? Effect.succeed(marker)
				: Effect.fail(
						migrationFailed(
							`migration target marker is missing or not ${activation} with the journal's final identity`,
						),
					)

		const finish = Effect.fnUntraced(function* (marker: StoreMarkerV2) {
			yield* fsCall(() =>
				durableJson(activeMarker, {
					...marker,
					activation: "active",
					lastMigration: {
						id: journal.migrationId,
						completedAt: DateTime.formatIso(DateTime.nowUnsafe()),
						fromVersion: journal.sourceVersion,
						toVersion: journal.targetVersion,
					},
				}),
			)
			const promoted: MigrationJournal = { ...journal, phase: "promoted" }
			yield* writeMigrationJournal(dataDir, promoted)
			return yield* archiveAndReturn(dataDir, promoted)
		})

		const activeExists = existsSync(activeData)
		const sourceExists = existsSync(sourceData)
		const targetExists = existsSync(targetData)
		if (existsSync(activeMarker)) yield* assertRealFile(activeMarker, "active store marker")

		// This branch includes the crash window after stagedMarker was moved to the
		// active marker path but before activation was rewritten from staging to
		// active. It is intentionally reachable from the public resume path.
		if (activeExists && sourceExists && !targetExists) {
			yield* assertRealDirectory(activeData, "active target data")
			yield* assertRealDirectory(sourceData, "retained source data")
			yield* assertRealFile(sourceMarker, "retained source marker")
			const marker = yield* syncCall(() => readMarker(activeData))
			if (marker === null) {
				if (!existsSync(stagedMarker))
					return yield* migrationFailed("promotion has an active target but no marker to recover")
				yield* assertRealFile(stagedMarker, "staged target marker")
				yield* fsCall(() => durableRename(stagedMarker, activeMarker))
				const moved = yield* syncCall(() => readMarker(activeData))
				const staged = yield* validateTargetMarker(moved, "staging")
				return yield* finish(staged)
			}
			const active = yield* validateTargetMarker(
				marker,
				marker.formatVersion === 2 ? marker.activation : "staging",
			)
			return yield* finish(active)
		}
		if (activeExists && sourceExists)
			return yield* migrationFailed(
				"source and active directories both exist before target cutover; promotion is ambiguous",
			)
		if (!activeExists && !sourceExists)
			return yield* migrationFailed(
				"both the source and rollback directories are missing; promotion is ambiguous",
			)
		if (!targetExists) return yield* migrationFailed("migration target disappeared before promotion")
		yield* assertRealDirectory(targetData, "migration target")
		const stagedTargetMarker = yield* syncCall(() => readMarker(journal.targetDataDir))
		const marker = yield* validateTargetMarker(stagedTargetMarker, "staging")
		yield* assertRealFile(stagedMarker, "staged target marker")
		// Cloned target contents were written with plain `fs.cp` and never fsynced;
		// durableRename below only makes the DIRECTORY ENTRIES durable. Without this,
		// a power loss after cutover can leave a durable active pointer naming a
		// store whose file contents never reached stable storage. Runs before the
		// renames so a crash-and-resume repeats it. Store trees carry
		// engine-managed symlinks, hence allowSymlinks.
		yield* fsCall(() => syncTree(targetData, { allowSymlinks: true }))

		if (!sourceExists) {
			yield* assertRealDirectory(activeData, "source data")
			if (!existsSync(activeMarker))
				return yield* migrationFailed("source marker is missing before promotion")
			yield* assertRealFile(activeMarker, "active source marker")
			yield* fsCall(() => durableRename(activeData, sourceData))
		}
		if (existsSync(activeMarker)) {
			if (existsSync(sourceMarker))
				return yield* migrationFailed(
					"source marker already exists with an active marker; promotion is ambiguous",
				)
			yield* assertRealFile(activeMarker, "active source marker")
			yield* fsCall(() => durableRename(activeMarker, sourceMarker))
		} else if (!existsSync(sourceMarker)) {
			return yield* migrationFailed("source marker disappeared before promotion could retain it")
		} else {
			yield* assertRealFile(sourceMarker, "retained source marker")
		}
		if (existsSync(activeData))
			return yield* migrationFailed(
				"active data appeared before target cutover; promotion is ambiguous",
			)
		yield* fsCall(() => durableRename(targetData, activeData))
		if (existsSync(activeMarker))
			return yield* migrationFailed("active marker unexpectedly exists after target cutover")
		if (!existsSync(stagedMarker))
			return yield* migrationFailed("staged target marker disappeared before target cutover")
		yield* fsCall(() => durableRename(stagedMarker, activeMarker))
		return yield* finish(marker)
	})

const reconcilePromotion = Effect.fnUntraced(function* (dataDir: string, journal: MigrationJournal) {
	yield* assertJournalPaths(dataDir, journal)
	yield* assertPromotionStoresClosed(dataDir, journal)
	const activeMarker = yield* syncCall(() => readMarker(dataDir))
	const finalIdentity = Arr.lastNonEmpty(journal.chain).to
	if (
		existsSync(resolve(dataDir)) &&
		markerMatches(activeMarker, finalIdentity, journal.targetStoreId, "active")
	) {
		if (existsSync(journal.targetDataDir))
			return yield* migrationFailed(
				"promotion has an active target and a duplicate staged target; refusing to guess",
			)
		yield* assertRealDirectory(dataDir, "active target data")
		const retainedSourceData = join(migrationRootPath(dataDir, journal.migrationId), "source", "data")
		yield* assertRealDirectory(retainedSourceData, "retained source data")
		yield* assertRealFile(storeMarkerPath(retainedSourceData), "retained source marker")
		const promoted: MigrationJournal = { ...journal, phase: "promoted" }
		yield* writeMigrationJournal(dataDir, promoted)
		return yield* archiveAndReturn(dataDir, promoted)
	}
	if (
		!existsSync(resolve(dataDir)) &&
		!existsSync(journal.targetDataDir) &&
		!existsSync(join(migrationRootPath(dataDir, journal.migrationId), "source", "data"))
	)
		return yield* migrationFailed(
			"migration promotion was interrupted in an ambiguous filesystem state; preserve all directories and inspect the journal",
		)
	return yield* promoteLocalStoreMigration(dataDir, journal)
})

const moduleForStep = (
	step: MigrationStepJournal,
	modules: ReadonlyArray<AnyLocalStoreMigrationModule>,
): Effect.Effect<AnyLocalStoreMigrationModule, LocalStoreMigrationFailedError> => {
	const module = Arr.findFirst(
		modules,
		(candidate) =>
			candidate.id === step.id &&
			candidate.moduleVersion === step.moduleVersion &&
			candidate.from.version === step.from.version &&
			candidate.from.fingerprint === step.from.fingerprint &&
			candidate.from.digest === step.from.digest &&
			candidate.from.chdb === step.from.chdb &&
			candidate.to.version === step.to.version &&
			candidate.to.fingerprint === step.to.fingerprint &&
			candidate.to.digest === step.to.digest &&
			candidate.to.chdb === step.to.chdb,
	)
	return Effect.fromOption(module).pipe(
		Effect.mapError(() =>
			migrationFailed(`unfinished local migration step ${step.id} is not available in this build`),
		),
	)
}

// Module decoders are synchronous by contract and reject malformed journal values by throwing.
// The registry erases module types, so the coordinator holds a decoded value opaquely.
const decodeStepState = (migration: AnyLocalStoreMigrationModule, value: unknown) =>
	syncCall(() => {
		const decoded: unknown = migration.decodeState(value)
		return decoded
	})

const decodeStepProgress = (migration: AnyLocalStoreMigrationModule, value: unknown) =>
	syncCall(() => {
		const decoded: unknown = migration.decodeProgress(value)
		return decoded
	})

const validateJournalModuleState = (
	journal: MigrationJournal,
	modules: ReadonlyArray<AnyLocalStoreMigrationModule>,
): Effect.Effect<void, MigrationError> =>
	Effect.forEach(
		journal.chain,
		(step, index) =>
			Effect.gen(function* () {
				const migration = yield* moduleForStep(step, modules)
				if (step.state !== undefined) yield* decodeStepState(migration, step.state)
				if (step.progress !== undefined) yield* decodeStepProgress(migration, step.progress)
				if ((step.status === "verified" || step.status === "completed") && step.state === undefined)
					return yield* migrationFailed(
						`unfinished local migration step ${index} has no recoverable state`,
					)
			}),
		{ discard: true },
	)

const makeModuleContext = (
	dataDir: string,
	journal: MigrationJournal,
	stepIndex: number,
	session: MigrationDbSession,
): Effect.Effect<
	{
		readonly context: MigrationModuleContext
		readonly current: () => MigrationJournal
		readonly setPhase: (phase: MigrationPhase) => void
	},
	LocalStoreMigrationFailedError
> =>
	Effect.suspend(() => {
		let current = journal
		const step = journal.chain[stepIndex]
		if (step === undefined)
			return Effect.fail(migrationFailed(`migration journal has no step ${stepIndex}`))
		const sourceDataDir = stepIndex === 0 ? dataDir : journal.targetDataDir
		const context: MigrationModuleContext = {
			dataDir,
			sourceDataDir,
			targetDataDir: journal.targetDataDir,
			source: step.from,
			target: step.to,
			cutoffAt: journal.cutoffAt,
			step,
			openSource: (fn, options = {}) => session.use(sourceDataDir, fn, { ...options, role: "source" }),
			openTarget: (fn, options = {}) =>
				session.use(journal.targetDataDir, fn, { ...options, role: "target" }),
			closeStores: session.close,
			ensureCapacity: stepIndex === 0 ? ensureMigrationCapacity(dataDir, session) : Effect.void,
			saveStep: (update) =>
				Effect.suspend((): Effect.Effect<void, MigrationError> => {
					const previous = current.chain[stepIndex]
					if (previous === undefined)
						return Effect.fail(migrationFailed(`migration journal has no step ${stepIndex}`))
					const nextStep: MigrationStepJournal = {
						...previous,
						...(!(update.state === undefined) ? { state: update.state } : undefined),
						...(!(update.progress === undefined) ? { progress: update.progress } : undefined),
					}
					current = {
						...current,
						chain: Arr.map(current.chain, (candidate, index) =>
							index === stepIndex ? nextStep : candidate,
						),
					}
					return writeMigrationJournal(dataDir, current)
				}),
		}
		return Effect.succeed({
			context,
			current: () => current,
			setPhase: (phase: MigrationPhase) => {
				current = { ...current, phase }
			},
		})
	})

type ModulePhase = "preflight-complete" | "target-created" | "copying" | "copy-verified"

/** Execute one module's typed lifecycle without giving it ownership of the
 * coordinator journal phase. This is also the seam used by fixture modules to
 * prove that a later conversion can be added without editing the coordinator. */
export const executeMigrationModule = (
	migration: AnyLocalStoreMigrationModule,
	context: MigrationModuleContext,
	step: MigrationStepJournal,
	options: {
		readonly prepareTarget: boolean
		readonly onPhase?: (phase: ModulePhase) => Effect.Effect<void, MigrationError>
	},
): Effect.Effect<{ readonly state: unknown; readonly progress: unknown }, MigrationError> =>
	Effect.gen(function* () {
		const onPhase = (phase: ModulePhase) => options.onPhase?.(phase) ?? Effect.void
		if (step.status === "verified" || step.status === "completed") {
			if (step.state === undefined)
				return yield* migrationFailed(
					`${migration.id} ${step.status} step has no recoverable persisted state`,
				)
			const state = yield* decodeStepState(migration, step.state)
			const progress = yield* decodeStepProgress(migration, step.progress)
			if (progress === undefined)
				return yield* migrationFailed(
					`${migration.id} ${step.status} step has no recoverable persisted progress`,
				)
			// Verification has already passed. The only remaining work is the
			// coordinator-owned marker commit, so no module lifecycle handler may run.
			return { state, progress }
		}
		const preflight = Effect.gen(function* () {
			const preflighted: unknown = yield* migration.preflight(context)
			if (preflighted === undefined)
				return yield* migrationFailed(`${migration.id} preflight returned no persisted state`)
			yield* context.saveStep({ state: preflighted })
			yield* onPhase("preflight-complete")
			return preflighted
		})
		let state: unknown =
			step.state === undefined ? undefined : yield* decodeStepState(migration, step.state)
		let progress: unknown = yield* decodeStepProgress(migration, step.progress)
		if (step.status === "pending") {
			state = yield* preflight
		} else {
			const recovered: { readonly state?: unknown; readonly progress?: unknown } =
				yield* migration.recover(context, state, progress)
			state = recovered.state ?? state
			progress = recovered.progress ?? progress
			yield* context.saveStep({ state, progress })
			// A process can die after the step is marked running but before its
			// preflight state is durable. Recovery may repair target-side progress,
			// but it must not let the step skip its transition-specific preflight.
			if (step.state === undefined && step.status === "running") state = yield* preflight
		}
		if (state === undefined)
			return yield* migrationFailed(`${migration.id} has no recoverable persisted state`)
		// A verified step is a commit-pending step: its target has passed the
		// transition-specific verifier, so a marker write may be retried, but a
		// mutating target preparation must never run again after that verification.
		if (
			(step.status === "pending" || step.status === "running") &&
			(options.prepareTarget || step.status === "pending")
		) {
			state = yield* migration.prepareTarget(context, state)
			if (state === undefined)
				return yield* migrationFailed(`${migration.id} prepareTarget returned no persisted state`)
			yield* context.saveStep({ state })
			yield* onPhase("target-created")
		}
		yield* onPhase("copying")
		progress = yield* migration.apply(context, state, progress)
		if (progress === undefined)
			return yield* migrationFailed(`${migration.id} apply returned no persisted progress`)
		yield* context.saveStep({ progress })
		yield* migration.verify(context, state, progress)
		yield* onPhase("copy-verified")
		return { state, progress }
	})

/** Run one step of the chain to `completed` and return the journal advanced past it. */
const executeChainStep = Effect.fnUntraced(function* (
	dataDir: string,
	input: MigrationJournal,
	modules: ReadonlyArray<AnyLocalStoreMigrationModule>,
	session: MigrationDbSession,
	freshlyAdvanced: boolean,
	onProgress: ((message: string) => void) | undefined,
) {
	let journal = input
	const stepIndex = journal.currentStepIndex
	const lifecycleStep = journal.chain[stepIndex]
	if (lifecycleStep === undefined)
		return yield* migrationFailed(`migration journal has no step ${stepIndex}`)
	const migration = yield* moduleForStep(lifecycleStep, modules)
	if (lifecycleStep.status === "pending") {
		const running: MigrationStepJournal = { ...lifecycleStep, status: "running" }
		journal = yield* updateJournal(dataDir, journal, {
			chain: Arr.map(journal.chain, (candidate, index) => (index === stepIndex ? running : candidate)),
		})
	}
	const targetMarker = yield* syncCall(() => readMarker(journal.targetDataDir))
	const prepareTarget = !markerMatches(targetMarker, migration.to, journal.targetStoreId, "staging")
	journal = yield* updateJournal(dataDir, journal, {
		phase:
			lifecycleStep.status === "pending" && stepIndex === 0
				? "planned"
				: lifecycleStep.status === "pending"
					? "target-created"
					: "copying",
	})
	const { context, current, setPhase } = yield* makeModuleContext(dataDir, journal, stepIndex, session)
	// Keep the persisted step running before invoking the handlers, but pass
	// the pre-transition status to the lifecycle seam. A newly started step
	// must preflight/apply; only a step recovered after a restart should call
	// recover first.
	const lifecycleInput = freshlyAdvanced ? { ...lifecycleStep, status: "pending" as const } : lifecycleStep
	yield* executeMigrationModule(migration, context, lifecycleInput, {
		prepareTarget,
		onPhase: (phase) =>
			Effect.suspend(() => {
				setPhase(phase)
				return Effect.asVoid(updateJournal(dataDir, current(), { phase }))
			}),
	})
	journal = yield* updateJournal(dataDir, current(), { phase: "copy-verified" })
	const activeStep = current().chain[stepIndex]
	if (activeStep === undefined) return yield* migrationFailed(`migration journal has no step ${stepIndex}`)
	if (activeStep.status !== "verified" && activeStep.status !== "completed") {
		const verifiedStep: MigrationStepJournal = { ...activeStep, status: "verified" }
		journal = yield* updateJournal(
			dataDir,
			{
				...current(),
				chain: Arr.map(current().chain, (candidate, index) =>
					index === stepIndex ? verifiedStep : candidate,
				),
			},
			{},
		)
	}

	yield* assertRealDirectory(journal.targetDataDir, "migration target")
	const targetDataDir = journal.targetDataDir
	const createdAt = journal.createdAt
	const targetStoreId = journal.targetStoreId
	yield* fsCall(() =>
		ensureStoreMarkerDurable(targetDataDir, migration.to, MAPLE_VERSION, createdAt, {
			activation: "staging",
			storeId: targetStoreId,
		}),
	)
	const finishedStep = current().chain[stepIndex]
	if (finishedStep === undefined)
		return yield* migrationFailed(`migration journal has no step ${stepIndex}`)
	const completedStep: MigrationStepJournal = { ...finishedStep, status: "completed" }
	const nextChain = Arr.map(current().chain, (candidate, index) =>
		index === stepIndex
			? completedStep
			: index === Num.increment(stepIndex)
				? { ...candidate, status: "running" as const }
				: candidate,
	)
	journal = yield* updateJournal(
		dataDir,
		{ ...current(), chain: nextChain },
		{
			currentStepIndex: Num.increment(stepIndex),
			phase: Num.increment(stepIndex) < current().chain.length ? "target-created" : "copy-verified",
		},
	)
	yield* Effect.sync(() =>
		onProgress?.(`${migration.id}: step ${Num.increment(stepIndex)}/${journal.chain.length} verified`),
	)
	return journal
})

export const executeMigrationChain = (
	dataDir: string,
	input: MigrationJournal,
	modules: ReadonlyArray<AnyLocalStoreMigrationModule>,
	onProgress?: (message: string) => void,
): Effect.Effect<MigrationJournal, MigrationError> =>
	// One shared connection session for the whole chain. Its release is
	// load-bearing: promotion renames the source and target directories, so no
	// connection (and no open-store sentinel) may outlive this function.
	Effect.acquireUseRelease(
		Effect.sync(() => makeMigrationDbSession(dataDir)),
		(session) =>
			Effect.suspend(() => {
				let journal = input
				let freshlyAdvanced = false
				return Effect.whileLoop({
					while: () => journal.currentStepIndex < journal.chain.length,
					body: () =>
						executeChainStep(dataDir, journal, modules, session, freshlyAdvanced, onProgress),
					step: (advanced) => {
						journal = advanced
						freshlyAdvanced = advanced.currentStepIndex < advanced.chain.length
					},
				}).pipe(Effect.map(() => journal))
			}),
		(session) => session.close,
	)

const withMigrationMaintenanceLock = <A>(
	dataDir: string,
	operationId: string,
	effect: Effect.Effect<A, MigrationError>,
): Effect.Effect<A, MigrationError> =>
	Effect.gen(function* () {
		const { resetTransactionPath, restoreTransactionPath, withMaintenanceLockEffect } =
			yield* Effect.tryPromise({
				try: () => import("./checkpoints"),
				catch: asMigrationError,
			})
		return yield* withMaintenanceLockEffect(
			dataDir,
			operationId,
			Effect.suspend((): Effect.Effect<A, MigrationError> =>
				existsSync(restoreTransactionPath(dataDir)) || existsSync(resetTransactionPath(dataDir))
					? Effect.fail(
							migrationFailed(
								`checkpoint recovery is pending; run \`${mapleCommand("start", commandScope({ dataDir }))}\` once to reconcile it before migrating the local store`,
							),
						)
					: effect,
			),
		).pipe(Effect.mapError(asMigrationError))
	})

const sourceStoreId = (marker: StoreMarker): string =>
	marker.formatVersion === 2 ? marker.storeId : `legacy-${marker.schema || "unversioned"}-${randomUUID()}`

const createJournal = (dataDir: string, plan: MigrationPlan, marker: StoreMarker) =>
	Effect.gen(function* () {
		const migrationId = `local-migration-${randomUUID()}`
		if (!Arr.isReadonlyArrayNonEmpty(plan.chain))
			return yield* migrationFailed("local store migration plan has no steps")
		const cutoff = yield* DateTime.now
		const created = yield* DateTime.now
		const cutoffAt = DateTime.formatIso(cutoff)
		const createdAt = DateTime.formatIso(created)
		const journal: MigrationJournal = {
			formatVersion: 2,
			migrationId,
			phase: "planned",
			chain: Arr.map(plan.chain, (migration): MigrationStepJournal => ({
				id: migration.id,
				moduleVersion: migration.moduleVersion,
				from: migration.from,
				to: migration.to,
				status: "pending",
			})),
			currentStepIndex: 0,
			sourceDataDir: resolve(dataDir),
			sourceStoreId: sourceStoreId(marker),
			sourceChdb: plan.source.chdb,
			sourceFingerprint: plan.source.fingerprint,
			sourceDigest: plan.source.digest,
			sourceVersion: plan.source.version,
			targetDataDir: join(migrationRootPath(dataDir, migrationId), "target", "data"),
			targetStoreId: randomUUID(),
			targetChdb: plan.target.chdb,
			targetFingerprint: plan.target.fingerprint,
			targetDigest: plan.target.digest,
			targetVersion: plan.target.version,
			cutoffAt,
			createdAt,
		}
		return journal
	})

const journalModules = (journal: MigrationJournal, modules: ReadonlyArray<AnyLocalStoreMigrationModule>) =>
	validateJournalModuleState(journal, modules).pipe(
		Effect.andThen(Effect.forEach(journal.chain, (step) => moduleForStep(step, modules))),
	)

const RESUMED_CHECKPOINT_DISPOSITION =
	"Existing checkpoints remain with the retained source and are not claimed restorable by the current schema; create a new checkpoint after promotion."

const migrationPlanFromJournal = (journal: MigrationJournal) =>
	Effect.map(journalModules(journal, localStoreMigrations()), (chain) =>
		planFromChain(
			{
				version: journal.sourceVersion,
				fingerprint: journal.sourceFingerprint,
				digest: journal.sourceDigest,
				chdb: journal.sourceChdb,
			},
			Arr.lastNonEmpty(journal.chain).to,
			chain,
			RESUMED_CHECKPOINT_DISPOSITION,
		),
	)

/** Resume only the journal-bound promotion phase. This public seam is kept
 * separate from ordinary source compatibility checks so a staged active
 * marker is accepted only when the journal proves that it belongs to the
 * target being promoted. */
export const resumeLocalStoreMigrationPromotion = (
	dataDir: string,
): Effect.Effect<MigrationResult, MigrationError> => {
	const resolvedDataDir = resolve(dataDir)
	return assertNoLiveServer(resolvedDataDir).pipe(
		Effect.andThen(
			withMigrationMaintenanceLock(
				resolvedDataDir,
				randomUUID(),
				Effect.gen(function* () {
					const current = yield* readMigrationJournal(resolvedDataDir)
					if (current === null || current.phase !== "promotion-started")
						return yield* migrationFailed("promotion journal disappeared before recovery")
					return yield* reconcilePromotion(resolvedDataDir, current)
				}),
			),
		),
	)
}

export interface RunMigrationOptions {
	readonly dataDir: string
	readonly dryRun?: boolean
	readonly onProgress?: (message: string) => void
}

const UNREADABLE_SOURCE_MARKER =
	"the source store has no readable marker; unknown stores fail closed and cannot be migrated"

export const noStoreYet = (dataDir: string) =>
	`there is no local store at ${dataDir} yet, so there is nothing to migrate; \`${mapleCommand("start", commandScope({ dataDir }))}\` creates one with the current schema`

/** Record a failed transaction in the journal, best effort, before the failure propagates. */
const recordFailure = (dataDir: string, current: MigrationJournal, error: unknown) =>
	Effect.gen(function* () {
		const persisted = yield* readMigrationJournal(dataDir).pipe(Effect.orElseSucceed(() => null))
		const failed = persisted ?? current
		if (failed.phase === "promoted") return
		yield* updateJournal(dataDir, failed, {
			phase:
				failed.phase === "planned" ||
				failed.phase === "preflight-complete" ||
				failed.phase === "promotion-started"
					? failed.phase
					: "failed",
			failure: describeError(error),
		}).pipe(Effect.ignore)
	})

/** Under the maintenance lock: create or re-validate the journal, run the chain, promote. */
const runLockedMigration = (
	dataDir: string,
	plan: MigrationPlan | null,
	markerState: StoreMarker | null,
	onProgress: ((message: string) => void) | undefined,
) =>
	Effect.gen(function* () {
		yield* assertNoLiveServer(dataDir)
		if (yield* syncCall(() => isStoreDirty(dataDir)))
			return yield* migrationFailed(
				`source store became dirty before the migration lock was acquired. ${sourceDirtyRecovery(dataDir)}`,
			)
		// The canonical journal is created, validated, and written only UNDER the
		// maintenance lock. The unlocked read above informed planning only: two
		// concurrent `schema migrate --yes` runs would otherwise both observe "no
		// journal", write competing journals with different migration ids, and
		// leave one executing a transaction the other's journal describes.
		let current = yield* readMigrationJournal(dataDir)
		if (current === null) {
			if (!plan || plan.chain.length === 0)
				return yield* migrationFailed("store already has the current schema")
			if (markerState === null) return yield* migrationFailed(UNREADABLE_SOURCE_MARKER)
			const created = yield* createJournal(dataDir, plan, markerState)
			yield* fsCall(() => ensurePrivateDirectory(migrationRootPath(dataDir, created.migrationId)))
			yield* fsCall(() =>
				ensurePrivateDirectory(join(migrationRootPath(dataDir, created.migrationId), "target")),
			)
			if (existsSync(created.targetDataDir))
				return yield* migrationFailed(
					"migration target directory already exists without a journal; refusing to reuse it",
				)
			yield* writeMigrationJournal(dataDir, created)
			current = created
		} else {
			yield* assertJournalPaths(dataDir, current)
			yield* journalModules(current, localStoreMigrations())
			if (markerState?.formatVersion === 2 && markerState.storeId !== current.sourceStoreId)
				return yield* migrationFailed(
					"unfinished local migration source store id does not match the active marker",
				)
		}
		const started = current
		return yield* Effect.gen(function* () {
			const modules = yield* journalModules(started, localStoreMigrations())
			const executed = yield* executeMigrationChain(dataDir, started, modules, onProgress)
			if (executed.currentStepIndex !== executed.chain.length)
				return yield* migrationFailed("migration chain did not reach its final verified step")
			yield* assertSameFilesystemPromotion(dataDir, executed)
			return yield* promoteLocalStoreMigration(dataDir, executed)
		}).pipe(
			Effect.tapCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.void
					: recordFailure(dataDir, started, Cause.squash(cause)),
			),
		)
	})

export const runLocalStoreMigration = (
	options: RunMigrationOptions,
): Effect.Effect<MigrationResult | MigrationPlan, MigrationError> =>
	Effect.gen(function* () {
		const dataDir = resolve(options.dataDir)
		let journal = yield* readMigrationJournal(dataDir)
		let markerState = yield* syncCall(() => readMarker(dataDir))

		// Promotion recovery is journal-bound and must happen before ordinary marker
		// compatibility checks. A staging marker in this phase is expected evidence,
		// not an active store that should be rejected by checkStoreCompatible().
		if (journal?.phase === "promotion-started") {
			yield* assertJournalPaths(dataDir, journal)
			return options.dryRun
				? yield* migrationPlanFromJournal(journal)
				: yield* resumeLocalStoreMigrationPromotion(dataDir)
		}

		if (journal?.phase === "promoted") {
			if (!markerState || markerState.formatVersion !== 2)
				return yield* migrationFailed("completed migration has no readable active v2 marker")
			const completedTarget = Arr.lastNonEmpty(journal.chain).to
			if (!markerMatches(markerState, completedTarget, journal.targetStoreId, "active"))
				return yield* migrationFailed(
					"completed migration journal does not match the active store; refusing to guess",
				)
			if (options.dryRun) return yield* planMigration(completedTarget)
			yield* archiveCompletedMigration(dataDir, journal)
			if (sameSchemaIdentity(completedTarget, CURRENT_LOCAL_SCHEMA))
				return migrationResult(journal, dataDir)
			markerState = yield* syncCall(() => readMarker(dataDir))
			journal = null
		}

		if (!markerState && journal === null)
			return yield* migrationFailed(
				(yield* syncCall(() => storeHasData(dataDir)))
					? UNREADABLE_SOURCE_MARKER
					: noStoreYet(dataDir),
			)
		if (!markerState && journal !== null && journal.phase !== "promotion-started")
			return yield* migrationFailed(
				"unfinished migration has no readable source marker; refusing to resume",
			)

		const sourceIdentity =
			markerState !== null
				? identityFromMarker(markerState)
				: journal === null
					? null
					: {
							version: journal.sourceVersion,
							fingerprint: journal.sourceFingerprint,
							digest: journal.sourceDigest,
							chdb: journal.sourceChdb,
						}
		if (!sourceIdentity)
			return yield* resolutionError(
				"unknown-schema",
				`the source fingerprint ${markerState?.schema ?? journal?.sourceFingerprint ?? "<none>"} is not registered; use an explicit reset only if data loss is acceptable`,
			)

		const compatibility = yield* syncCall(() => checkStoreCompatible(dataDir))
		if (!compatibility.compatible)
			return yield* resolutionError(
				"chdb-mismatch",
				`source is not compatible with this chDB build: ${compatibility.found}`,
			)
		const pendingJournal = journal
		const plan = pendingJournal === null ? yield* planMigration(sourceIdentity) : null
		if (options.dryRun) {
			if (pendingJournal === null) return plan ?? (yield* planMigration(sourceIdentity))
			const resumedChain = yield* journalModules(pendingJournal, localStoreMigrations())
			return {
				...planFromChain(
					sourceIdentity,
					Arr.lastNonEmpty(pendingJournal.chain).to,
					resumedChain,
					RESUMED_CHECKPOINT_DISPOSITION,
				),
				requiresQuiescence: true,
			}
		}
		yield* assertNoLiveServer(dataDir)
		if (!(yield* syncCall(() => storeHasData(dataDir))))
			return yield* migrationFailed(
				"the local store is empty; start normally to bootstrap it instead of migrating",
			)
		yield* assertRealDirectory(dataDir, "source data")
		yield* assertRealFile(storeMarkerPath(dataDir), "source store marker")
		if (yield* syncCall(() => isStoreDirty(dataDir)))
			return yield* migrationFailed(
				`source store was not cleanly closed. ${pendingJournal === null ? dirtyStoreRecovery(dataDir) : sourceDirtyRecovery(dataDir)}`,
			)

		return yield* withMigrationMaintenanceLock(
			dataDir,
			randomUUID(),
			runLockedMigration(dataDir, plan, markerState, options.onProgress),
		)
	})

export const migrationStatus = (
	dataDir: string,
): Effect.Effect<
	{
		readonly marker: StoreMarker | null
		readonly journal: MigrationJournal | null
		readonly physicalCheck: "not-run" | "available-after-open"
	},
	MigrationError
> =>
	Effect.gen(function* () {
		const marker = yield* syncCall(() => readMarker(dataDir))
		const journal = yield* readMigrationJournal(dataDir)
		const hasData = yield* syncCall(() => storeHasData(dataDir))
		return { marker, journal, physicalCheck: hasData ? "available-after-open" : "not-run" }
	})
