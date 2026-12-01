// Archive calibration was removed. A run an older Maple interrupted can leave a
// checkpoint pin, restored scratch and sample output behind. Archive
// reconciliation retires them so a stale pin never over-retains a checkpoint.

import { type Dirent, readdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { Array as Arr, Effect, Option, Result, String as Str } from "effect"
import { assertCheckpointPinIdentity, checkpointPinsRoot, releaseCheckpointPin } from "../checkpoints"
import { debugLog } from "../debug-log"
import { ArchiveError } from "./errors"
import { classifyArchivePathSyncOrThrow as classifyArchivePathSync } from "./paths"

/** The pin purpose every calibration run used (`archive-calibrate:<operation-id>`). */
const PIN_PURPOSE_PREFIX = "archive-calibrate:"
/** Calibration's derived scratch subdir: `calibrate-<operation-id>`. */
const SCRATCH_SUBDIR = /^calibrate-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface LegacyCalibrationCleanup {
	readonly releasedPins: number
	readonly removedDirectories: number
	readonly failures: ReadonlyArray<string>
}

const archiveError = (error: unknown): ArchiveError =>
	new ArchiveError({ message: error instanceof Error ? error.message : String(error) })

/** Directory entries, or none when the directory is absent or unreadable. */
const entriesOf = (dir: string): Effect.Effect<ReadonlyArray<Dirent>> =>
	Effect.try({ try: () => readdirSync(dir, { withFileTypes: true }), catch: archiveError }).pipe(
		Effect.orElseSucceed((): ReadonlyArray<Dirent> => []),
	)

/** Remove `path` only when it is a real directory beneath `root` (no symlinks). */
const removeOwnedDirectory = (
	root: string,
	path: string,
	label: string,
): Effect.Effect<boolean, ArchiveError> =>
	Effect.try({ try: () => classifyArchivePathSync(root, path, label), catch: archiveError }).pipe(
		Effect.flatMap((topology) =>
			topology === "real-directory"
				? Effect.tryPromise({
						try: () => rm(path, { recursive: true, force: true }),
						catch: archiveError,
					}).pipe(Effect.as(true))
				: Effect.succeed(false),
		),
	)

/** One cleanup step: `true` when it removed something, `false` when it skipped, or why it failed. */
type CleanupStep = Result.Result<boolean, string>

const skipped: Effect.Effect<CleanupStep> = Effect.succeed(Result.succeed(false))

const countDone = (steps: ReadonlyArray<CleanupStep>): number =>
	Arr.filter(steps, (step) => Result.isSuccess(step) && step.success).length

const failuresOf = (steps: ReadonlyArray<CleanupStep>): ReadonlyArray<string> => Arr.getFailures(steps)

const releaseCalibrationPin = (
	dataDir: string,
	checkpointId: string,
	pinPath: string,
): Effect.Effect<CleanupStep> =>
	Effect.gen(function* () {
		// A pin that does not validate is not provably calibration's; leave it.
		const pin = yield* Effect.tryPromise({
			try: () => assertCheckpointPinIdentity(dataDir, checkpointId, pinPath),
			catch: archiveError,
		}).pipe(Effect.option)
		if (Option.isNone(pin) || !Str.startsWith(PIN_PURPOSE_PREFIX)(pin.value.purpose))
			return yield* skipped
		const purpose = pin.value.purpose
		return yield* Effect.tryPromise({
			try: () => releaseCheckpointPin(dataDir, checkpointId, pinPath, purpose),
			catch: archiveError,
		}).pipe(
			Effect.as(true),
			Effect.mapError((error) => `pin ${pinPath}: ${error.message}`),
			Effect.result,
		)
	})

/**
 * Release every calibration pin, remove calibration scratch and the archive's
 * `calibration/` tree. Must run under the maintenance lock. Never fails: a
 * leftover it cannot remove stays over-retained and is reported under --debug.
 */
export const retireLegacyCalibration = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
): Effect.Effect<LegacyCalibrationCleanup> =>
	Effect.gen(function* () {
		const pinsRoot = checkpointPinsRoot(dataDir)
		const pinsEntries = yield* entriesOf(pinsRoot)
		const pinStepsByCheckpoint = yield* Effect.forEach(
			Arr.filter(pinsEntries, (entry) => entry.isDirectory()),
			(checkpointDir) =>
				entriesOf(join(pinsRoot, checkpointDir.name)).pipe(
					Effect.flatMap((files) =>
						Effect.forEach(
							Arr.filter(files, (file) => file.isFile() && Str.endsWith(".json")(file.name)),
							(file) =>
								releaseCalibrationPin(
									dataDir,
									checkpointDir.name,
									join(pinsRoot, checkpointDir.name, file.name),
								),
						),
					),
				),
		)
		const pinSteps = Arr.flatten(pinStepsByCheckpoint)
		const scratchEntries = yield* entriesOf(scratchRoot)
		const scratchSteps = yield* Effect.forEach(
			Arr.filter(scratchEntries, (entry) => SCRATCH_SUBDIR.test(entry.name)),
			(entry) =>
				removeOwnedDirectory(
					scratchRoot,
					join(scratchRoot, entry.name),
					"legacy calibration scratch",
				).pipe(
					Effect.mapError((error) => `scratch ${entry.name}: ${error.message}`),
					Effect.result,
				),
		)
		const earlierSteps = [...pinSteps, ...scratchSteps]
		// The recovery record and samples go last, and only once every pin is gone.
		const calibrationSteps: ReadonlyArray<CleanupStep> =
			failuresOf(earlierSteps).length === 0
				? yield* removeOwnedDirectory(
						archiveDir,
						join(archiveDir, "calibration"),
						"legacy calibration directory",
					).pipe(
						Effect.mapError((error) => `calibration dir: ${error.message}`),
						Effect.result,
						Effect.map(Arr.of),
					)
				: []
		const releasedPins = countDone(pinSteps)
		const removedDirectories = countDone([...scratchSteps, ...calibrationSteps])
		const failures = failuresOf([...earlierSteps, ...calibrationSteps])
		yield* Effect.sync(() => {
			if (releasedPins + removedDirectories > 0)
				debugLog(
					"retired legacy archive calibration state",
					`${releasedPins} pin(s), ${removedDirectories} dir(s)`,
				)
			for (const failure of failures) debugLog("legacy archive calibration cleanup skipped", failure)
		})
		return { releasedPins, removedDirectories, failures }
	})
