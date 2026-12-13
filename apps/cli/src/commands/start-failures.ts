import { Number as Num, Clock, Duration, Effect, Option, Predicate, Schema, String as Str } from "effect"
import { FileSystem } from "effect/FileSystem"
import { dirname } from "node:path"
import { annotateOutcome, EXIT_START_REFUSED, markFailedExit } from "../core/outcomes"
import { describeFailure, formatFailure } from "../lib/failure"
import { encodeJsonEffect } from "@maple/local-server/json"
import { dim } from "../lib/style"
import { dataDirSidecarPath } from "@maple/local-server/store-version"
import { ChdbError } from "@maple/local-server/chdb"
import { ServerBindError } from "@maple/local-server/serve"
import {
	LocalStoreDirtyError,
	LocalStoreFromNewerMapleError,
	LocalStoreIncompatibleError,
	LocalStoreMigrationError,
	LocalStoreSchemaStaleError,
	ServerStateError,
} from "@maple/local-server/store-errors"
import { ProjectorModuleError } from "../server/eventing/projector-modules"
import { BackgroundServerExitedError, ServerOptionError } from "./server-errors"

/**
 * Deterministic `maple start` refusals under a supervisor (launchd KeepAlive,
 * systemd, a shell loop) restarted the CLI about once a second for weeks, and
 * every restart billed one error event. A small record beside the data dir
 * lets a repeat of the same failure back off and stay out of telemetry.
 */

/** Failures that fail the same way on every retry until a human acts. */
const isDeterministicStartFailure = Predicate.some([
	Schema.is(ChdbError),
	// The store refusals: each names a command a person has to run first.
	Schema.is(LocalStoreDirtyError),
	Schema.is(LocalStoreIncompatibleError),
	Schema.is(LocalStoreSchemaStaleError),
	Schema.is(LocalStoreFromNewerMapleError),
	Schema.is(LocalStoreMigrationError),
	Schema.is(ServerStateError),
	// A flag or env var the CLI cannot use stays wrong until the config changes.
	Schema.is(ServerOptionError),
	// A module that fails to load or register fails identically until it is replaced.
	Schema.is(ProjectorModuleError),
])

/** Deduped and backed off like the rest, but a supervisor should keep retrying:
 *  a port held by a server that is still stopping frees itself. */
const isTransientStartFailure = Schema.is(ServerBindError)

/** A `start -d` child that exited with the refusal status already decided it is final. */
const isRefusedChildExit = (error: unknown): boolean =>
	Schema.is(BackgroundServerExitedError)(error) && error.exitCode === EXIT_START_REFUSED

/** Exits 78, so a supervisor configured for it stops restarting. */
export const isNonRestartableStartFailure = (error: unknown): boolean =>
	isDeterministicStartFailure(error) || isRefusedChildExit(error)

export const isGuardedStartFailure = (error: unknown): boolean =>
	isNonRestartableStartFailure(error) || isTransientStartFailure(error)

const StartFailureRecord = Schema.Struct({
	fingerprint: Schema.String,
	consecutive: Schema.Number,
	lastAtMs: Schema.Number,
	lastReportedAtMs: Schema.Number,
})
export type StartFailureRecord = typeof StartFailureRecord.Type

/** A transient failure reports once per hour while it repeats. */
export const REPORT_INTERVAL_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** A non-restartable refusal waits on a person, so it reports once a day while it
 *  repeats, however far apart the restarts are. A successful start clears it. */
export const REFUSAL_REPORT_INTERVAL_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
/** Failures further apart than this are not a tight loop: no backoff. */
export const STREAK_WINDOW_MS = Num.multiply(Num.multiply(10, 60), 1000)
export const MAX_BACKOFF_MS = Num.multiply(60, 1000)

/** Tag plus message with numbers masked, so a changing PID or port is one failure. */
export const startFailureFingerprint = (error: unknown): string => {
	const report = describeFailure(error)
	return `${report.tag}:${Str.replace(/\d+/g, "#")(report.message)}`
}

export interface StartFailureDecision {
	readonly report: boolean
	readonly backoffMs: number
	readonly record: StartFailureRecord
}

/** Whether to report this failure and how long to wait before exiting. Interactive
 *  runs never wait: a person retrying by hand is not a restart loop. */
export const decideStartFailure = (
	previous: Option.Option<StartFailureRecord>,
	fingerprint: string,
	nowMs: number,
	interactive: boolean,
	reportIntervalMs: number = REPORT_INTERVAL_MS,
): StartFailureDecision => {
	// Reporting follows the same failure across any gap (a supervisor restarting
	// every half hour is still one problem); the backoff only follows a tight loop.
	const sameFailure = Option.filter(previous, (record) => record.fingerprint === fingerprint)
	const streak = Option.filter(
		sameFailure,
		(record) => Num.subtract(nowMs, record.lastAtMs) < STREAK_WINDOW_MS,
	)
	const consecutive = Option.match(streak, {
		onNone: () => 1,
		onSome: (record) => Num.increment(record.consecutive),
	})
	const report = Option.match(sameFailure, {
		onNone: () => true,
		onSome: (record) => Num.subtract(nowMs, record.lastReportedAtMs) >= reportIntervalMs,
	})
	const lastReportedAtMs = Option.match(
		Option.filter(sameFailure, () => !report),
		{
			onNone: () => nowMs,
			onSome: (record) => record.lastReportedAtMs,
		},
	)
	const backoffMs =
		interactive || consecutive < 3
			? 0
			: Num.ReducerMin.combine(Num.multiply(1000, 2 ** Num.subtract(consecutive, 3)), MAX_BACKOFF_MS)
	return {
		report,
		backoffMs,
		record: { fingerprint, consecutive, lastAtMs: nowMs, lastReportedAtMs },
	}
}

const RECORD_NAME = "start-failures.json"
/** A `start -d` child keeps its own streak; sharing one would reset both on every run. */
const CHILD_RECORD_NAME = "start-failures-child.json"

export const startFailuresPath = (dataDir: string, name: string = RECORD_NAME): string =>
	dataDirSidecarPath(dataDir, name)

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(StartFailureRecord))

export const readStartFailureRecord = (dataDir: string, name: string = RECORD_NAME) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		return yield* fs.readFileString(startFailuresPath(dataDir, name)).pipe(
			Effect.map(decodeRecord),
			Effect.orElseSucceed(() => Option.none<StartFailureRecord>()),
		)
	})

const writeRecord = (dataDir: string, name: string, record: StartFailureRecord) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		const path = startFailuresPath(dataDir, name)
		yield* fs.makeDirectory(dirname(path), { recursive: true })
		const text = yield* encodeJsonEffect(record)
		yield* fs.writeFileString(path, `${text}\n`)
	}).pipe(Effect.ignore)

/** A server that came up ends any streak, its `start -d` parent's included. */
export const clearStartFailures = (dataDir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		yield* fs.remove(startFailuresPath(dataDir, RECORD_NAME), { force: true })
		yield* fs.remove(startFailuresPath(dataDir, CHILD_RECORD_NAME), { force: true })
	}).pipe(Effect.ignore)

const handleStartFailure = <E>(
	dataDir: string,
	name: string,
	error: E,
	nowMs: number,
	interactive: boolean,
) =>
	Effect.gen(function* () {
		const previous = yield* readStartFailureRecord(dataDir, name)
		const final = isNonRestartableStartFailure(error)
		const decision = decideStartFailure(
			previous,
			startFailureFingerprint(error),
			nowMs,
			interactive,
			final ? REFUSAL_REPORT_INTERVAL_MS : REPORT_INTERVAL_MS,
		)
		yield* writeRecord(dataDir, name, decision.record)
		if (final) {
			yield* Effect.sync(() => {
				process.exitCode = EXIT_START_REFUSED
			})
		}
		if (decision.backoffMs > 0) {
			yield* Effect.sync(() =>
				process.stderr.write(
					dim(
						`◌ maple start failed the same way ${decision.record.consecutive} times in a row; ` +
							`waiting ${Duration.format(Duration.millis(decision.backoffMs))} before exiting\n`,
					),
				),
			)
			yield* Effect.sleep(Duration.millis(decision.backoffMs))
		}
		if (decision.report) return yield* Effect.fail(error)
		// Already reported in this streak: leave the root span `Ok`, but still exit
		// non-zero so `Restart=on-failure` and `SuccessfulExit=false` keep retrying.
		yield* annotateOutcome(`repeated:${describeFailure(error).tag}`)
		yield* Effect.sync(() => {
			process.stderr.write(formatFailure(describeFailure(error)))
			markFailedExit()
		})
	})

/** Back off and dedupe repeats of a start failure; non-restartable ones exit 78.
 *  `detachedChild`: a `start -d` child, which never waits since its parent is polling. */
export const guardStartFailures =
	(dataDir: string, options: { readonly detachedChild?: boolean } = {}) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | void, E, R | FileSystem> =>
		self.pipe(
			Effect.catchIf(isGuardedStartFailure, (error) =>
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis
					const interactive = yield* Effect.sync(
						() => options.detachedChild === true || process.stdin.isTTY === true,
					)
					const name = options.detachedChild === true ? CHILD_RECORD_NAME : RECORD_NAME
					return yield* handleStartFailure(dataDir, name, error, nowMs, interactive)
				}),
			),
		)
