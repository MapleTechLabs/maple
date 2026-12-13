// The coordinator-owned migration journal envelope. Deliberately independent of
// the executable module registry and its schema snapshots, so a host that only
// needs to know whether a migration is unfinished can read it without them.
import { readFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import {
	decodeMigrationJournal,
	type MigrationJournalSchema,
	type MigrationPhase,
} from "./local-store-migrations/journal-schema"
import { decodeJsonSync } from "./json"
import type { LocalSchemaIdentity } from "./schema-identity"
import { adoptLegacySidecars, dataDirSidecarPath } from "./store-version"
import { describeError, errnoCode, syscallError } from "./store-errors"
import { LocalStoreMigrationFailedError, migrationFailed } from "./local-store-migrations/errors"
import { Number as Num, Effect, Option, Array as Arr, String as Str } from "effect"

const NONTERMINAL_PHASES = new Set<MigrationPhase>([
	"planned",
	"preflight-complete",
	"target-created",
	"copying",
	"copy-verified",
	"promotion-started",
	"failed",
])

export const isMigrationIncomplete = (phase: MigrationPhase): boolean => NONTERMINAL_PHASES.has(phase)

export type MigrationJournal = typeof MigrationJournalSchema.Type

export const migrationJournalPath = (dataDir: string): string =>
	dataDirSidecarPath(dataDir, "maple-store-migration.json")

export const migrationRootPath = (dataDir: string, migrationId: string): string =>
	join(dirname(resolve(dataDir)), ".maple-migrations", migrationId)

export const migrationHistoryPath = (dataDir: string, migrationId: string): string =>
	join(migrationRootPath(dataDir, migrationId), "journal.json")

/** The absolute `path`, or a failure when it escapes the migration `root`. */
export const safeMigrationPath = (
	path: string,
	root: string,
	label: string,
): Effect.Effect<string, LocalStoreMigrationFailedError> => {
	const absolute = resolve(path)
	const relativePath = relative(resolve(root), absolute)
	return relativePath === "" ||
		relativePath === ".." ||
		Str.startsWith("../")(relativePath) ||
		resolve(root) === absolute
		? Effect.fail(migrationFailed(`${label} escapes migration root`))
		: Effect.succeed(absolute)
}

export const assertJournalPaths = Effect.fnUntraced(function* (dataDir: string, journal: MigrationJournal) {
	const source = resolve(dataDir)
	if (resolve(journal.sourceDataDir) !== source)
		return yield* migrationFailed(
			"local migration journal source does not match the configured data directory",
		)
	const root = migrationRootPath(dataDir, journal.migrationId)
	yield* safeMigrationPath(journal.targetDataDir, root, "migration target")
	if (resolve(dirname(journal.targetDataDir)) !== resolve(join(root, "target")))
		return yield* migrationFailed("local migration journal target is outside its owned target directory")
	if (
		journal.chain.length === 0 ||
		journal.currentStepIndex < 0 ||
		journal.currentStepIndex > journal.chain.length
	)
		return yield* migrationFailed("local migration journal chain state is invalid")
	const final = journal.chain.at(-1)
	if (
		final === undefined ||
		final.to.version !== journal.targetVersion ||
		final.to.fingerprint !== journal.targetFingerprint ||
		final.to.digest !== journal.targetDigest
	)
		return yield* migrationFailed("local migration journal final target does not match its chain")
})

/** Same structural schema on the same chDB build; revisions and manifest digests are informational. */
export const sameSchemaIdentity = (a: LocalSchemaIdentity, b: LocalSchemaIdentity): boolean =>
	a.version === b.version && a.fingerprint === b.fingerprint && a.digest === b.digest && a.chdb === b.chdb

/** The first broken chain invariant, as the message a reader reports. */
const journalChainViolation = (journal: MigrationJournal): string | undefined => {
	const { chain, currentStepIndex: current } = journal
	if (current < 0 || current > chain.length) return "migration journal currentStepIndex is invalid"
	const first = chain[0]
	const last = chain.at(-1)
	if (first === undefined || last === undefined) return "migration journal chain is empty"
	if (
		!sameSchemaIdentity(first.from, {
			version: journal.sourceVersion,
			fingerprint: journal.sourceFingerprint,
			digest: journal.sourceDigest,
			chdb: journal.sourceChdb,
		})
	)
		return "migration journal source identity does not match its first step"
	if (
		!sameSchemaIdentity(last.to, {
			version: journal.targetVersion,
			fingerprint: journal.targetFingerprint,
			digest: journal.targetDigest,
			chdb: journal.targetChdb,
		})
	)
		return "migration journal target identity does not match its final step"
	const broken = Arr.findFirstIndex(
		Arr.zip(chain, chain.slice(1)),
		([previous, step]) => !sameSchemaIdentity(previous.to, step.from),
	)
	if (Option.isSome(broken))
		return `migration journal step ${Num.increment(broken.value)} does not continue the previous step`
	const unfinished = Arr.findFirstIndex(chain.slice(0, current), (step) => step.status !== "completed")
	if (Option.isSome(unfinished))
		return `migration journal step ${unfinished.value} precedes currentStepIndex but is not completed`
	const started = Arr.findFirstIndex(
		chain.slice(Num.increment(current)),
		(step) => step.status !== "pending",
	)
	if (Option.isSome(started))
		return `migration journal step ${Num.sum(Num.increment(current), started.value)} follows currentStepIndex but is not pending`
	if (current === chain.length) {
		if (Arr.some(chain, (step) => step.status !== "completed"))
			return "migration journal currentStepIndex reaches the end before all steps are completed"
	} else {
		const currentStep = chain[current]
		if (currentStep === undefined) return "migration journal currentStepIndex is invalid"
		const currentStatus = currentStep.status
		const plannedStart = journal.phase === "planned" && current === 0
		if (plannedStart) {
			if (currentStatus !== "pending" && currentStatus !== "running")
				return "planned migration journal must begin with a pending or running step"
		} else if (currentStatus !== "running" && currentStatus !== "verified") {
			return "migration journal current step must be running or verified"
		}
	}
	if (journal.phase === "promotion-started" || journal.phase === "promoted") {
		if (current !== chain.length || Arr.some(chain, (step) => step.status !== "completed"))
			return `${journal.phase} migration journal must contain an entirely completed chain`
	}
	if (
		(journal.phase === "preflight-complete" ||
			journal.phase === "target-created" ||
			journal.phase === "copying") &&
		current === chain.length
	)
		return `${journal.phase} migration journal must still have an active current step`
	if (journal.phase === "planned" && current !== 0)
		return "planned migration journal must have currentStepIndex zero"
	if (
		journal.phase === "failed" &&
		current === chain.length &&
		Arr.some(chain, (step) => step.status !== "completed")
	)
		return "failed migration journal cannot end before all steps are completed"
	return undefined
}

const journalViolation = (journal: MigrationJournal): string | undefined => {
	if (journal.currentStepIndex > journal.chain.length)
		return "migration journal currentStepIndex is invalid"
	const chainViolation = journalChainViolation(journal)
	if (chainViolation !== undefined) return chainViolation
	return Option.getOrUndefined(
		Arr.findFirst(journal.chain, (step, index) =>
			step.status !== "verified" && step.status !== "completed"
				? Option.none()
				: step.state === undefined
					? Option.some(
							`migration journal step ${index} is ${step.status} but has no persisted state`,
						)
					: step.progress === undefined
						? Option.some(
								`migration journal step ${index} is ${step.status} but has no persisted progress`,
							)
						: Option.none(),
		),
	)
}

const journalReadError = (error: unknown): LocalStoreMigrationFailedError =>
	new LocalStoreMigrationFailedError({
		message: `cannot read local migration journal: ${describeError(error)}`,
		cause: error,
	})

/** Read and validate only the coordinator-owned journal envelope. This path is
 * intentionally independent of the executable module registry so target-only
 * abandonment remains available when a newer build cannot bind a historical
 * module or its persisted state is corrupt. */
export const readMigrationJournalStructureEffect = (
	dataDir: string,
): Effect.Effect<MigrationJournal | null, LocalStoreMigrationFailedError> =>
	Effect.gen(function* () {
		const text = yield* Effect.try({
			// A custom-named store may still keep its journal at the pre-sidecar path.
			try: () => adoptLegacySidecars(dataDir),
			catch: syscallError,
		}).pipe(
			Effect.andThen(
				Effect.tryPromise({
					try: () => readFile(migrationJournalPath(dataDir), "utf8"),
					catch: syscallError,
				}),
			),
			Effect.catchIf(
				(error) => errnoCode(error.cause) === "ENOENT",
				() => Effect.succeed(null),
			),
			Effect.mapError((error) => journalReadError(error.cause)),
		)
		if (text === null) return null
		const journal = yield* Effect.try({
			try: () => decodeMigrationJournal(decodeJsonSync(text)),
			catch: journalReadError,
		})
		const violation = journalViolation(journal)
		return violation === undefined ? journal : yield* journalReadError(violation)
	})

/** Promise shell for `retained-leftovers.ts`, which has not moved to Effect yet. */
export const readMigrationJournalStructure = (dataDir: string): Promise<MigrationJournal | null> =>
	Effect.runPromise(readMigrationJournalStructureEffect(dataDir))
