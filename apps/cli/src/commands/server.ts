import { Number as Num, Clock, DateTime, Duration, Effect, Option, Array as Arr, String as Str } from "effect"
import { FileSystem } from "effect/FileSystem"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import { HttpClient, HttpClientResponse } from "effect/http"
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { ensurePortFree, startServer } from "@maple/local-server/serve"
import { TelemetryLayer } from "../core/telemetry"
import { loadProjectorModules, resolveProjectorModulePaths } from "../server/eventing/projector-modules"
import {
	ACCESS_TOKEN_ENV,
	INGEST_KEY_ENV,
	type RemoteAuth,
	remoteAuthFromEnv,
} from "@maple/local-server/remote-auth"
import { CURRENT_LOCAL_SCHEMA } from "@maple/local-server/schema-identity"
import { storeBlocker, type StoreBlocker } from "@maple/local-server/store-gate"
import {
	dataDirSidecarPath,
	legacySidecarPath,
	ownsLegacySidecars,
	SERVER_PID_NAME,
	serverDiscoveryPath,
	serverPidPath,
	storeMarkerPath,
	UNVERSIONED_STORE,
} from "@maple/local-server/store-version"
import { durableJson } from "@maple/local-server/durable-files"
import {
	abandonLocalStoreMigration,
	localMigrationIsIncomplete,
} from "@maple/local-server/local-store-migrations"
import {
	adoptLegacyStoreFiles,
	claimPidFileExclusive,
	ignoreFailure,
	locatePidFile,
	pidOwner,
	readPidSnapshot,
	refuseIfRunning,
	releasePidFile,
	sameSnapshot,
	STALE_PID,
} from "@maple/local-server/store-claim"
import { isProcessAlive } from "@maple/local-server/process-liveness"
import { readDiscovery, removeDiscoveryFor, removeStaleDiscovery } from "@maple/local-server/server-discovery"
import {
	describeError,
	DirtyStorePolicy as DirtyStorePolicySchema,
	LocalStoreDirtyError,
	LocalStoreFromNewerMapleError,
	LocalStoreIncompatibleError,
	LocalStoreMigrationError,
	LocalStoreSchemaStaleError,
	ServerStateError,
	ServerStateFileError,
	stateFileError,
} from "@maple/local-server/store-errors"
import {
	type CheckpointAvailability,
	checkpointAvailability,
	checkpointRefreshBackoff,
	createCheckpoint,
	formatCheckpointRefreshBackoff,
	maintenanceInProgress,
	parseCheckpointId,
	reconcileCheckpointRecovery,
	resetLiveStorePreservingCheckpoints,
	resolveChdbConfigFile,
	restoreCheckpoint,
} from "@maple/local-server/checkpoints"
import { resolveUiAssets } from "@maple/local-server/ui-assets"
import { clearStartFailures, guardStartFailures } from "./start-failures"
import {
	acquireInMemoryStore,
	type InMemoryStore,
	inMemoryConflicts,
	inMemoryDiscoveryPath,
	inMemoryStartFailuresKey,
} from "./in-memory-store"
import { debugLog } from "../lib/debug"
import { MAPLE_VERSION } from "@maple/local-server/version"
import { jsonFormatRequested, writeJson } from "./json-output"
import {
	BackgroundServerExitedError,
	BackgroundServerSpawnError,
	BackgroundServerTimeoutError,
	CheckpointChildError,
	CheckpointUnavailableError,
	ServerOptionError,
	ServerStopTimeoutError,
} from "./server-errors"
import { amber, bold, cyan, dim, green, MARK_LINES, MARK_WIDTH, underline } from "../lib/style"
import {
	buildCheckpointChildArgs,
	buildDetachedChildArgs,
	canonicalUrlHostname,
	type CommandScope,
	commandScope,
	connectionHostForBindHost,
	defaultDataDir,
	type DirtyStorePolicy,
	hostedDashboardUrl,
	hostedUiOrigin,
	storeChangedSince,
	LocalStatus,
	mapleCommand,
	PID_HANDOVER_ENV,
	prettyPath,
	resolveAdvertiseHost,
	ServerDiscovery,
	serverProbeUrl,
	serverUrl,
	validateHost,
} from "./server-args"
import {
	configuredBindHost,
	configuredLocalUiUrl,
	DEFAULT_LOCAL_PORT,
	defaultBindHost,
	isLoopbackHostname,
	optionalEnvString,
} from "@maple/local-server/local-address"

const remoteUiUrl = (): Effect.Effect<string, ServerOptionError> =>
	Effect.flatMap(configuredLocalUiUrl, (configured) =>
		Effect.try({
			try: () => {
				hostedUiOrigin(configured)
				return configured
			},
			catch: (error) =>
				new ServerOptionError({
					source: "MAPLE_LOCAL_UI_URL",
					message: `invalid MAPLE_LOCAL_UI_URL: ${describeError(error)}`,
				}),
		}),
	)

const validatedHost = (source: string, value: string): Effect.Effect<string, ServerOptionError> =>
	Effect.try({
		try: () => validateHost(value),
		catch: (error) =>
			new ServerOptionError({ source, message: `invalid ${source}: ${describeError(error)}` }),
	})

/**
 * What the banner says about authentication: which secrets guard the listener,
 * or a warning when a non-loopback listener leaves ingest or reads open.
 */
export const authSummary = (auth: RemoteAuth, bindHost: string): string | undefined => {
	const open = [
		...(auth.ingestKey === undefined ? [`ingest (${INGEST_KEY_ENV})`] : []),
		...(auth.accessToken === undefined ? [`dashboard and queries (${ACCESS_TOKEN_ENV})`] : []),
	]
	if (open.length === 0) return "ingest key + access token"
	if (isLoopbackHostname(bindHost)) return undefined
	return amber(`⚠ open to anyone who can reach this address: ${Arr.join(open, ", ")}`)
}

/** The startup banner shown once the server is listening. `dashboardUrl` is the
 *  URL the user should open (the bundled same-origin UI by default, or
 *  `local.maple.dev` with `--hosted-ui`); `undefined` when no UI. */
const startBanner = (
	bindAddr: string,
	connectAddr: string,
	dataDir: string,
	dashboardUrl: string | undefined,
	offline: boolean,
	scope: CommandScope,
	authLine: string | undefined,
	inMemory: InMemoryStore | undefined,
): string => {
	// No leading indent here: the gutter below supplies it.
	const row = (key: string, value: string) => `${dim(Str.padEnd(11)(key))}${value}`
	const content = [
		// The lockup. Mono has only one face, so the tension that carries it in
		// the UI (display vs. mono) becomes weight: `maple` bold, `local` dim.
		`${bold("maple")} ${dim("local")}`,
		`${green("●")} listening on ${cyan(underline(bindAddr))}`,
		"",
		...(connectAddr === bindAddr ? [] : [row("connect", cyan(connectAddr))]),
		row("OTLP/HTTP", `POST ${dim("/v1/{traces,logs,metrics}")}`),
		row("env", `export OTEL_EXPORTER_OTLP_ENDPOINT=${connectAddr}`),
		`${Str.repeat(11)(" ")}export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
		`${Str.repeat(11)(" ")}export OTEL_SERVICE_NAME=my-service`,
		row("query", `POST ${dim("/local/query")}`),
		...(dashboardUrl
			? [
					row("dashboard", cyan(dashboardUrl)),
					...(offline ? [`${Str.repeat(11)(" ")}${dim("· hosted UI: pass --hosted-ui")}`] : []),
				]
			: []),
		inMemory === undefined
			? row("data", prettyPath(dataDir))
			: row(
					"data",
					`${inMemory.tmpfs ? "in memory" : "temporary"}  ${dim(`· deleted on exit (${prettyPath(inMemory.root)})`)}`,
				),
		...(authLine === undefined ? [] : [row("auth", authLine)]),
		row(
			"pid",
			`${process.pid}  ${dim("· stop with")} ${inMemory === undefined ? bold(mapleCommand("stop", scope)) : bold("Ctrl-C")}`,
		),
	]

	// The mark rides in a left gutter rather than sitting above the rows, so it
	// costs no vertical space: the content is already as tall as the mark. On a
	// terminal too narrow to seat it, the mark is dropped and the wordmark
	// carries local mode alone; a wrapped banner is worse than no glyph.
	//
	// The threshold covers the gutter plus the key column plus a readable value.
	// It deliberately does NOT measure the longest line: a dashboard URL or a
	// `--data-dir` can be arbitrarily long, and those already wrap today. Gating
	// on them would make the glyph blink out for reasons the user can't see.
	const lines =
		(process.stderr.columns ?? 80) >= 72
			? Array.from({ length: Num.ReducerMax.combine(MARK_LINES.length, content.length) }, (_, i) =>
					Str.trimEnd(
						`  ${amber(MARK_LINES[i] ?? Str.repeat(MARK_WIDTH)(" "))}   ${content[i] ?? ""}`,
					),
				)
			: Arr.map(content, (line) => `  ${line}`)

	return `\n${Arr.join(lines, "\n")}\n\n`
}

const alreadyRunning =
	(scope: CommandScope) =>
	(pid: number | undefined): ServerStateError =>
		new ServerStateError({
			message:
				`maple is already running or starting${pid === undefined ? "" : ` (PID ${pid})`}; ` +
				`stop it with \`${mapleCommand("stop", scope)}\``,
		})

const runningRefusal =
	(scope: CommandScope) =>
	(pid: number | undefined): ServerStateError =>
		new ServerStateError({
			message:
				`maple is running${pid === undefined ? "" : ` (PID ${pid})`}; ` +
				`stop it first with \`${mapleCommand("stop", scope)}\``,
		})

/** Explicit adoption of pre-namespacing state files, logged under `--debug`. */
const adoptSidecars = (dataDir: string): Effect.Effect<void, ServerStateFileError> =>
	Effect.flatMap(adoptLegacyStoreFiles(dataDir), (adopted) =>
		Effect.sync(() => {
			if (adopted.length > 0) debugLog("adopted legacy store files", Arr.join(adopted, ", "))
		}),
	)

/**
 * `GET /local/status`, untraced: readiness polls hit ECONNREFUSED until the
 * child binds, and each would otherwise close an `http.client` span as `Error`
 * inside an `Ok` root span. `TracerDisabledWhen` is scoped to this request so
 * real calls stay traced.
 */
const fetchLocalStatus = (
	baseUrl: string,
	timeout: Duration.Input = "500 millis",
): Effect.Effect<Option.Option<LocalStatus>, never, HttpClient.HttpClient> =>
	HttpClient.get(`${baseUrl}/local/status`).pipe(
		Effect.flatMap(HttpClientResponse.filterStatusOk),
		Effect.flatMap(HttpClientResponse.schemaBodyJson(LocalStatus)),
		Effect.timeout(timeout),
		Effect.option,
		Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
	)

const port = Flag.optional(
	Flag.Int("port").pipe(
		Flag.withDescription(
			`Port for OTLP/HTTP ingest, the query API, and the bundled UI (default: ${DEFAULT_LOCAL_PORT}, auto-falls back if busy)`,
		),
	),
)

const host = Flag.String("host").pipe(
	Flag.withDescription(
		`Local server host (env: MAPLE_LOCAL_BIND_HOST; off loopback, set ${INGEST_KEY_ENV} and ${ACCESS_TOKEN_ENV})`,
	),
	Flag.withDefault(defaultBindHost()),
)

const checkpointPort = Flag.optional(
	Flag.Int("port").pipe(
		Flag.withDescription(
			"Port of the running `maple start` server to checkpoint (default: the port that server recorded for this data dir, else 4318)",
		),
	),
)

const checkpointHost = Flag.String("host").pipe(
	Flag.withDescription(
		"Host of the running `maple start` server to checkpoint (env: MAPLE_LOCAL_BIND_HOST)",
	),
	Flag.withDefault(defaultBindHost()),
)

const advertiseHostFlag = Flag.optional(
	Flag.String("advertise-host").pipe(
		Flag.withDescription(
			"Hostname or address printed for clients and the bundled UI (env: MAPLE_LOCAL_ADVERTISE_HOST)",
		),
	),
)

const dataDirFlag = Flag.optional(
	Flag.String("data-dir").pipe(
		Flag.withDescription("Embedded ClickHouse data directory (default: ~/.maple/data)"),
	),
)

const projectorModuleFlag = Flag.String("projector-module").pipe(
	Flag.withDescription(
		"Load a trusted local projector .mjs module (repeatable; executes with Maple's permissions)",
	),
	Flag.atLeast(0),
)

const chdbConfigFileFlag = Flag.optional(
	Flag.String("chdb-config-file").pipe(
		Flag.withDescription(
			"ClickHouse config file for embedded chDB (default: a generated backups-enabled config beside the data dir)",
		),
	),
)

const minimumRawTelemetryRetentionDaysFlag = Flag.optional(
	Flag.Int("minimum-raw-telemetry-retention-days").pipe(
		Flag.withDescription(
			"Persist a monotonic raw-table retention floor (minimum 90 days; survives reset and restore)",
		),
	),
)

const backgroundFlag = Flag.Boolean("background").pipe(
	Flag.withAlias("d"),
	Flag.withDescription(
		"Run the server detached (logs to maple.log beside the data dir, e.g. ~/.maple/maple.log); stop with `maple stop`",
	),
	Flag.withDefault(false),
)

const resetFlag = Flag.Boolean("reset").pipe(
	Flag.withDescription(
		"Wipe live chDB data before starting while preserving checkpoints; use after an incompatible upgrade",
	),
	Flag.withDefault(false),
)

/** Default refresh cadence. A crash costs at most this much telemetry. */
const CHECKPOINT_INTERVAL_DEFAULT = "30m"

// Optional, not defaulted: `--in-memory` refuses both even when given their default.
const checkpointIntervalFlag = Flag.optional(
	Flag.String("checkpoint-interval").pipe(
		Flag.withDescription(
			`How often to refresh the store's restore point while running (e.g. 45s, 30m, 2h; \`off\` to disable; default ${CHECKPOINT_INTERVAL_DEFAULT})`,
		),
	),
)

const onDirtyStoreFlag = Flag.optional(
	Flag.Literals("on-dirty-store", DirtyStorePolicySchema.literals).pipe(
		Flag.withDescription(
			"Recovery policy when the local chDB store was not cleanly closed (default: fail)",
		),
	),
)

const yesFlag = Flag.Boolean("yes").pipe(
	Flag.withAlias("y"),
	Flag.withDescription("Skip the confirmation prompt"),
	Flag.withDefault(false),
)

const checkpointIdFlag = Flag.optional(
	Flag.String("checkpoint-id").pipe(
		Flag.withDescription("Restore one immutable checkpoint ID instead of the selected current"),
	),
)

const inMemoryFlag = Flag.Boolean("in-memory").pipe(
	Flag.withDescription(
		"Keep telemetry for this run only: a throwaway store (tmpfs on Linux when it has room) deleted on exit, with no checkpoints",
	),
	Flag.withDefault(false),
)

const offlineFlag = Flag.Boolean("offline").pipe(
	Flag.withDescription("Use the UI bundled in this binary (now the default; kept for compatibility)"),
	Flag.withDefault(false),
)

const hostedUiFlag = Flag.Boolean("hosted-ui").pipe(
	Flag.withDescription(
		"Point the dashboard banner at the hosted local.maple.dev UI instead of the bundled same-origin UI",
	),
	Flag.withDefault(false),
)

const openFlag = Flag.Boolean("open").pipe(
	Flag.withDescription("Open the local dashboard in your browser once ready"),
	Flag.withDefault(false),
)

const openUrlInBrowser = (url: string): void => {
	const cmd =
		process.platform === "darwin"
			? ["open", url]
			: process.platform === "win32"
				? ["cmd", "/c", "start", "", url]
				: ["xdg-open", url]
	Effect.runSync(
		Effect.try({
			try: () => {
				Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" })
			},
			catch: () => "open-failed" as const,
		}).pipe(Effect.ignore),
	)
}

const logFilePath = (dataDir: string): string => dataDirSidecarPath(dataDir, "maple.log")

/** `maple.log` is rotated to `maple.log.1` at a background start once it passes this. */
const LOG_ROTATE_BYTES = Num.multiply(Num.multiply(10, 1024), 1024)

/**
 * What to tell someone whose local store was left dirty, given whether a
 * checkpoint is actually restorable. Every branch names at least one command
 * that will work from the state they are in, for the store they named.
 */
export const dirtyStoreRecoveryAdvice = (
	availability: CheckpointAvailability,
	scope: CommandScope = {},
): string => {
	const resetCommand = bold(mapleCommand("start --reset", scope))
	if (availability.available) {
		return (
			`Run \`${bold(mapleCommand("restore --yes", scope))}\` to restore from the last checkpoint ` +
			`(${dim(availability.checkpointId)}), or \`${resetCommand}\` to wipe it.`
		)
	}
	if (availability.reason === "other_build") {
		const taken = `The last checkpoint (${dim(availability.checkpointId)}) was taken by another maple build, which this one cannot restore (${availability.detail}). `
		return availability.restoreWith === null
			? `${taken}Start fresh with \`${resetCommand}\`, which discards the live data.`
			: taken +
					`Restore it with maple ${availability.restoreWith}: \`${bold(mapleCommand(`update --tag v${availability.restoreWith}`, scope))}\`, ` +
					`then \`${bold(mapleCommand("restore --yes", scope))}\`. ` +
					`Or start fresh with \`${resetCommand}\`, which discards the live data.`
	}
	const why =
		availability.reason === "none"
			? "No checkpoint has ever been taken for this store, so there is nothing to restore from"
			: `The checkpoint registry is unusable (${availability.detail}), so restoring from it is not safe`
	return (
		`${why}; the unreadable live data cannot be recovered. ` +
		`Start fresh with \`${resetCommand}\`; ` +
		`once running, \`${bold(mapleCommand("checkpoint", scope))}\` creates a restore point for next time.`
	)
}

/** How long `maple start --background` waits for the detached child to report
 *  ready, and how often it checks. Opening a large store (physical-schema
 *  verification, retired-day replay) can take well over the old 10s. */
const BACKGROUND_READY_POLL_MS = 200
const BACKGROUND_READY_TIMEOUT_MS = 120_000
/** After this long, say why we are still waiting rather than looking hung. */
const BACKGROUND_SLOW_NOTICE_MS = 5_000
/** How long a timed-out child gets to shut down cleanly after SIGTERM. */
const BACKGROUND_ABORT_GRACE_MS = 20_000

/**
 * Parse `--checkpoint-interval`. `off`/`0` disables refreshing and returns
 * `undefined`; anything unparseable is rejected rather than silently defaulted,
 * because a typo that quietly turned checkpointing off would reintroduce exactly
 * the data loss this exists to prevent.
 */
export const parseCheckpointInterval = (value: string): Duration.Duration | undefined | "invalid" => {
	const raw = Str.toLowerCase(Str.trim(value))
	if (raw === "off" || raw === "0" || raw === "none") return undefined
	const parsed = Str.match(/^(\d+)\s*(s|m|h)$/)(raw)
	if (Option.isNone(parsed)) return "invalid"
	const match = parsed.value
	const amount = Number(match[1])
	if (amount <= 0) return undefined
	return match[2] === "s"
		? Duration.seconds(amount)
		: match[2] === "m"
			? Duration.minutes(amount)
			: Duration.hours(amount)
}

/**
 * Should `maple start` take an opening checkpoint? Only ever the first one, and
 * only for a store that actually holds something.
 *
 * A store that already has a checkpoint, or one whose registry is present but
 * *unusable*, is one the user is already managing. Taking another on every
 * start would be a background BACKUP nobody asked for, and overwriting an
 * unusable registry would destroy the evidence of why it broke.
 *
 * `hasLiveData` is what keeps this honest. Backing up an empty store produces a
 * checkpoint that restores to nothing; the case worth protecting is the store
 * that already has telemetry and has never been checkpointed, which is every
 * existing install on the first start after upgrading.
 */
export const needsInitialCheckpoint = (availability: CheckpointAvailability, hasLiveData: boolean): boolean =>
	hasLiveData && !availability.available && availability.reason === "none"

/**
 * Does the store hold live data, as opposed to just the preserved checkpoint
 * registry? `backups` is skipped for the same reason it is skipped when the
 * live store is reset: it is not part of the data being protected.
 */
const storeHasLiveData = (dataDir: string): Effect.Effect<boolean, never, FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		return yield* fs.readDirectory(dataDir).pipe(
			Effect.map((entries) => Arr.some(entries, (entry) => entry !== "backups")),
			Effect.orElseSucceed(() => false),
		)
	})

/**
 * Take the store's FIRST checkpoint, once the server is up, if it has none.
 * Runs after the banner, so it delays nothing the user is waiting on, and is
 * non-fatal: a store that cannot be checkpointed still serves telemetry.
 * Returns when the checkpoint was started, if one was taken.
 */
const ensureInitialCheckpoint = (
	target: CheckpointTarget,
	hadLiveData: boolean,
): Effect.Effect<Option.Option<number>> =>
	Effect.gen(function* () {
		const availability = yield* checkpointAvailability(target.dataDir)
		if (!needsInitialCheckpoint(availability, hadLiveData)) return Option.none<number>()

		yield* Effect.sync(() =>
			process.stderr.write(dim("◌ taking the store's first checkpoint (restore point)…\n")),
		)
		const startedAt = yield* Clock.currentTimeMillis
		return (yield* takeCheckpointQuietly(target, "initial"))
			? Option.some(startedAt)
			: Option.none<number>()
	})

/** The child prints progress and hints around its `error:` line; without one, its last line. */
export const childFailureReason = (output: string): string => {
	const lines = Str.split("\n")(Str.trim(output))
	const reason = Option.orElse(Arr.findFirst(lines, Str.startsWith("error: ")), () => Arr.last(lines))
	return Str.replace(/^error: /, "")(Option.getOrElse(reason, () => output))
}

/** A refresh can fail on a store the first checkpoint also failed for, and then nothing stands. */
export const checkpointFailedNote = (
	reason: "initial" | "refresh",
	hasRestorePoint: boolean,
	retryCommand: string,
	why: string,
): string =>
	reason === "refresh" && hasRestorePoint
		? `could not refresh the checkpoint (${why}); the previous one still stands`
		: `could not take ${reason === "initial" ? "an initial checkpoint" : "a checkpoint, and this store has no restore point yet"} (${why}); run ${bold(retryCommand)} to retry`

interface CheckpointTarget {
	readonly dataDir: string
	readonly host: string
	readonly port: number
	readonly scope: CommandScope
}

/**
 * Take a checkpoint without ever letting it end the server.
 *
 * Spawned as a CHILD `maple checkpoint`, the same thing a user runs by hand:
 * the child posts `BACKUP` to this server and then validates the result in
 * its own chDB process, which the server's single connection cannot host.
 *
 * The child is a scoped resource: if shutdown interrupts us mid-checkpoint, the
 * release asks it to stop and WAITS for it, so it never outlives the server
 * holding the maintenance lock (the next `start`/`restore` would be refused).
 * The child finishes its locked section before exiting, and the listener is
 * still up while we wait because this fiber is released before the server.
 *
 * Quiet on stderr but never silent: the child's own output carries the cause
 * under `--debug`. `root: true` keeps each checkpoint its own trace instead of
 * hanging off the long-lived `maple` span the loop was forked under.
 */
const takeCheckpointQuietly = (
	target: CheckpointTarget,
	reason: "initial" | "refresh",
): Effect.Effect<boolean> =>
	Effect.acquireUseRelease(
		Effect.try({
			try: () =>
				Bun.spawn(
					[
						process.execPath,
						...buildCheckpointChildArgs({
							entry: process.argv[1],
							host: target.host,
							port: target.port,
							dataDir: target.dataDir,
						}),
					],
					{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
				),
			catch: (error): CheckpointChildError =>
				new CheckpointChildError({
					reason,
					exitCode: -1,
					message: `could not spawn maple checkpoint: ${describeError(error)}`,
				}),
		}),
		(child) =>
			Effect.all(
				[Effect.promise(() => child.exited), Effect.promise(() => new Response(child.stderr).text())],
				{ concurrency: "unbounded" },
			).pipe(
				Effect.flatMap(([exitCode, stderr]) =>
					exitCode === 0
						? Effect.void
						: Effect.fail(
								new CheckpointChildError({
									reason,
									exitCode,
									message: Str.trim(stderr) || `maple checkpoint exited ${exitCode}`,
								}),
							),
				),
			),
		(child) =>
			child.exitCode === null && child.signalCode === null
				? Effect.sync(() => child.kill("SIGTERM")).pipe(
						Effect.andThen(Effect.promise(() => child.exited)),
						Effect.asVoid,
					)
				: Effect.void,
	).pipe(
		Effect.matchEffect({
			onSuccess: () =>
				Effect.sync(() => {
					process.stderr.write(
						reason === "initial"
							? `${green("✓")} checkpoint taken; recover an unclean shutdown with ` +
									`${bold(mapleCommand("restore --yes", target.scope))}\n`
							: dim("◌ checkpoint refreshed\n"),
					)
					return true
				}),
			onFailure: (error) =>
				Effect.map(checkpointAvailability(target.dataDir), (availability) => {
					debugLog(`checkpoint (${reason}) failed`, error.message)
					process.stderr.write(
						dim(
							`◌ ${checkpointFailedNote(reason, availability.available, mapleCommand("checkpoint", target.scope), childFailureReason(error.message))}\n`,
						),
					)
					return false
				}),
		}),
		Effect.withSpan("cli.checkpoint", {
			root: true,
			attributes: { "maple.checkpoint.reason": reason },
		}),
	)

/**
 * Refresh the store's restore point on an interval for as long as the server
 * runs. Exports accepted while a checkpoint is taken are not in it, so a crash
 * can cost one interval plus the time of two checkpoints, more after failures.
 *
 * A refresh copies and re-reads the whole store, so an idle server skips it: once
 * this process has a checkpoint, a tick with nothing ingested or deleted since that
 * checkpoint started (`/local/status` `lastIngestAtMs`/`lastDeleteAtMs`) has nothing
 * new to protect. Consecutive
 * failures back the interval off (`checkpointRefreshBackoff`).
 */
const checkpointRefreshLoop = (
	target: CheckpointTarget,
	interval: Duration.Duration,
	initialTakenAtMs: Option.Option<number>,
): Effect.Effect<never, never, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		let lastTakenAtMs = Option.getOrUndefined(initialTakenAtMs)
		const statusUrl = serverUrl(target.host, target.port)
		return yield* Effect.forever(
			Effect.gen(function* () {
				const backoff = yield* checkpointRefreshBackoff(target.dataDir, interval)
				const note = formatCheckpointRefreshBackoff(
					backoff,
					mapleCommand(
						"checkpoint",
						commandScope({ dataDir: target.dataDir, port: target.port, host: target.host }),
					),
				)
				if (note !== null) yield* Effect.sync(() => process.stderr.write(dim(`◌ ${note}\n`)))
				yield* Effect.sleep(backoff.delay)
				if (lastTakenAtMs !== undefined) {
					const status = yield* fetchLocalStatus(statusUrl, "5 seconds")
					if (!storeChangedSince(Option.getOrUndefined(status), lastTakenAtMs)) {
						debugLog(
							"checkpoint refresh skipped",
							"nothing ingested or deleted since the last checkpoint",
						)
						return
					}
				}
				const startedAt = yield* Clock.currentTimeMillis
				if (yield* takeCheckpointQuietly(target, "refresh")) lastTakenAtMs = startedAt
			}),
		)
	})

const fileSize = (path: string): number =>
	Effect.runSync(
		Effect.try({ try: () => statSync(path).size, catch: stateFileError(path, "stat") }).pipe(
			Effect.orElseSucceed(() => 0),
		),
	)

/** Keep `maple.log` bounded: every background start appends to it. */
const rotateLogIfLarge = (logPath: string): Effect.Effect<void> =>
	fileSize(logPath) > LOG_ROTATE_BYTES
		? ignoreFailure(() => renameSync(logPath, `${logPath}.1`))
		: Effect.void

/** The child's own failure from what this run appended to the log: its last
 *  `error:` line, else its last line. Error output shows one line only. */
const childFailureLine = (logPath: string, fromByte: number): string =>
	Effect.runSync(
		Effect.try({
			try: () => {
				const lines = Arr.filter(
					Arr.map(
						Str.split("\n")(readFileSync(logPath).subarray(fromByte).toString("utf8")),
						(line) => Str.trim(line),
					),
					(line) => line.length > 0,
				)
				return Option.getOrElse(
					Option.orElse(
						Arr.findLast(lines, (line) => Str.startsWith("error:")(line)),
						() => Arr.last(lines),
					),
					() => "",
				)
			},
			catch: stateFileError(logPath, "read"),
		}).pipe(Effect.orElseSucceed(() => "")),
	)

interface DetachedStart {
	readonly reset: boolean
	readonly projectorModules: readonly string[]
	readonly bindHost: string
	readonly advertiseHost: string
	readonly port: number
	readonly dataDir: string
	readonly offline: boolean
	readonly open: boolean
	readonly hostedUiUrl: string | undefined
	readonly chdbConfigFile: string | undefined
	readonly onDirtyStore: DirtyStorePolicy
	readonly minimumRawTelemetryRetentionDays: number | undefined
	readonly checkpointInterval: string
	readonly scope: CommandScope
	readonly authLine: string | undefined
}

type ChildReadiness = { readonly kind: "ready" } | { readonly kind: "exited" } | { readonly kind: "timeout" }

/**
 * Re-exec `maple start` detached, dropping `--background`/`-d` so the child runs
 * the normal foreground path. Called with this process holding the PID claim
 * before any store recovery or reset; the child inherits the claim via
 * `PID_HANDOVER_ENV`, validates its modules, then performs those operations, so
 * the store is never unclaimed in between. Ready means
 * `/local/status` answers with the CHILD's pid: a `/health` 200 could come from
 * another server already on the port.
 */
const startDetached = (options: DetachedStart) =>
	Effect.gen(function* () {
		const logPath = logFilePath(options.dataDir)
		yield* rotateLogIfLarge(logPath)
		const logOffset = fileSize(logPath)
		// Rebuild the command explicitly rather than slicing argv: a Bun-compiled
		// binary injects a virtual `/$bunfs/...` entrypoint at argv[1] that must
		// not be forwarded. In dev (`bun run src/bin.ts`) argv[1] is the real
		// script and Bun needs it; in the compiled binary execPath alone suffices.
		const childArgs = buildDetachedChildArgs({
			reset: options.reset,
			projectorModules: options.projectorModules,
			entry: process.argv[1],
			host: options.bindHost,
			advertiseHost: options.advertiseHost,
			port: options.port,
			dataDir: options.dataDir,
			offline: options.offline,
			chdbConfigFile: options.chdbConfigFile,
			onDirtyStore: options.onDirtyStore,
			minimumRawTelemetryRetentionDays: options.minimumRawTelemetryRetentionDays,
			checkpointInterval: options.checkpointInterval,
		})

		const spawnError = (error: unknown) =>
			new BackgroundServerSpawnError({
				logPath,
				message: `failed to spawn background server: ${describeError(error)}`,
			})
		// The child gets its own copy of the log descriptor; ours is closed right after.
		const child = yield* Effect.acquireUseRelease(
			Effect.try({ try: () => openSync(logPath, "a", 0o600), catch: spawnError }),
			(fd) =>
				Effect.try({
					try: () => {
						const proc = Bun.spawn([process.execPath, ...childArgs], {
							stdin: "ignore",
							stdout: fd,
							stderr: fd,
							env: { ...process.env, [PID_HANDOVER_ENV]: String(process.pid) },
						})
						proc.unref()
						return proc
					},
					catch: spawnError,
				}),
			(fd) => ignoreFailure(() => closeSync(fd)),
		)
		const childRunning = () => child.exitCode === null && child.signalCode === null

		const bindAddr = serverUrl(options.bindHost, options.port)
		const connectAddr = serverUrl(options.advertiseHost, options.port)
		const probeAddr = serverProbeUrl(options.bindHost, options.port)
		// One span for the whole readiness wait, never one per probe.
		const readiness = yield* Effect.gen(function* () {
			const startedAt = yield* Clock.currentTimeMillis
			// Recursion depth is bounded by the readiness timeout over the poll interval.
			const probe = (
				attempt: number,
				noticed: boolean,
			): Effect.Effect<ChildReadiness, never, HttpClient.HttpClient> =>
				Effect.gen(function* () {
					const currentTimeMs = yield* Clock.currentTimeMillis
					if (Num.subtract(currentTimeMs, startedAt) >= BACKGROUND_READY_TIMEOUT_MS) {
						return { kind: "timeout" } satisfies ChildReadiness
					}
					yield* Effect.sleep(`${BACKGROUND_READY_POLL_MS} millis`)
					if (!childRunning()) {
						yield* Effect.annotateCurrentSpan({
							"maple.server.probe_attempt": attempt,
							"maple.server.exited_early": true,
						})
						return { kind: "exited" } satisfies ChildReadiness
					}
					const status = yield* fetchLocalStatus(probeAddr)
					// Fallback for a server without `/local/status`: the discovery file
					// is only written once the child is listening.
					const discovery: Option.Option<ServerDiscovery> = Option.isSome(status)
						? Option.none()
						: yield* readDiscovery(serverDiscoveryPath(options.dataDir))
					if (
						(Option.isSome(status) && status.value.pid === child.pid) ||
						(Option.isSome(discovery) && discovery.value.pid === child.pid)
					) {
						yield* Effect.annotateCurrentSpan({ "maple.server.probe_attempt": attempt })
						return { kind: "ready" } satisfies ChildReadiness
					}
					const checkedAtMs = yield* Clock.currentTimeMillis
					if (!noticed && Num.subtract(checkedAtMs, startedAt) > BACKGROUND_SLOW_NOTICE_MS) {
						yield* Effect.sync(() =>
							process.stderr.write(
								dim("◌ still opening the store (large stores take longer)…\n"),
							),
						)
						return yield* probe(Num.increment(attempt), true)
					}
					return yield* probe(Num.increment(attempt), noticed)
				})
			return yield* probe(1, false)
		}).pipe(Effect.withSpan("server.wait_ready", { attributes: { "server.address": probeAddr } }))

		if (readiness.kind === "exited") {
			const cause = childFailureLine(logPath, logOffset)
			return yield* new BackgroundServerExitedError({
				logPath,
				exitCode: child.exitCode,
				message:
					`background server exited during startup` +
					(cause ? ` (${Str.replace(/^error:\s*/, "")(cause)})` : "") +
					`; full log: ${prettyPath(logPath)}`,
			})
		}
		if (readiness.kind === "timeout") {
			// Never leave a half-started child behind: the next start would only
			// report it as "already running".
			yield* Effect.sync(() => child.kill("SIGTERM"))
			const stopped = yield* Effect.promise(() => child.exited).pipe(
				Effect.timeout(`${BACKGROUND_ABORT_GRACE_MS} millis`),
				Effect.option,
			)
			return yield* new BackgroundServerTimeoutError({
				logPath,
				timeoutMs: BACKGROUND_READY_TIMEOUT_MS,
				message:
					`background server did not become ready within ${Num.divideUnsafe(BACKGROUND_READY_TIMEOUT_MS, 1000)}s ` +
					(Option.isSome(stopped)
						? "and was stopped"
						: `and is still shutting down (PID ${child.pid}); stop it with \`${mapleCommand("stop", options.scope)}\``) +
					`. Check ${prettyPath(logPath)}`,
			})
		}

		const assets = options.offline ? yield* resolveUiAssets : undefined
		const dashboardUrl = options.offline
			? assets !== undefined
				? `${connectAddr}/`
				: undefined
			: options.hostedUiUrl === undefined
				? undefined
				: hostedDashboardUrl(options.hostedUiUrl, options.port)
		yield* Effect.sync(() => {
			process.stderr.write(
				`${
					`${green("✓")} maple started in background ${dim(`(PID ${child.pid})`)}\n` +
					`  ${dim("listening")} ${cyan(underline(bindAddr))}\n`
				}${connectAddr === bindAddr ? "" : `  ${dim("connect")}   ${cyan(connectAddr)}\n`}${dashboardUrl === undefined ? "" : `  ${dim("dashboard")} ${cyan(dashboardUrl)}\n`}${options.authLine === undefined ? "" : `  ${dim("auth")}      ${options.authLine}\n`}` +
					`  ${dim("env")}       export OTEL_EXPORTER_OTLP_ENDPOINT=${connectAddr}\n` +
					`            export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n` +
					`            export OTEL_SERVICE_NAME=my-service\n` +
					`  ${dim("logs")}      ${prettyPath(logPath)}\n` +
					`  ${dim("stop")}      ${bold(mapleCommand("stop", options.scope))}\n`,
			)
			if (options.open && dashboardUrl !== undefined) {
				openUrlInBrowser(dashboardUrl)
			}
		})
	})

/** After a reset or wipe: the pre-reset checkpoints stay, pinned against rotation. */
const reportPreserved = (count: number, scope: CommandScope): Effect.Effect<void> =>
	count === 0
		? Effect.void
		: Effect.sync(() =>
				process.stderr.write(
					dim(
						`  kept ${count} checkpoint${count === 1 ? "" : "s"} (pinned; release with ` +
							`\`${mapleCommand("schema gc --apply --release-preserved", scope)}\`)\n`,
					),
				),
			)

/**
 * Closing the terminal sends SIGHUP, whose default kills the server with chDB open and leaves the
 * store dirty. Shut down as `maple stop` does instead. Only with a terminal: `nohup` ignores the
 * signal and always redirects stdout, and a listener here would undo that.
 */
export const stopOnTerminalClose = (isTerminal: boolean) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const onHangup = () => process.kill(process.pid, "SIGTERM")
			if (isTerminal) process.on("SIGHUP", onHangup)
			return onHangup
		}),
		(onHangup) => Effect.sync(() => process.removeListener("SIGHUP", onHangup)),
	)

/** A `start -d` parent's PID, when this process is its detached child. */
const pidHandoverFrom = (): number | undefined => {
	const pid = Number.parseInt(process.env[PID_HANDOVER_ENV] ?? "", 10)
	return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

export const start = Command.make("start", {
	host,
	advertiseHost: advertiseHostFlag,
	port,
	dataDir: dataDirFlag,
	chdbConfigFile: chdbConfigFileFlag,
	projectorModules: projectorModuleFlag,
	minimumRawTelemetryRetentionDays: minimumRawTelemetryRetentionDaysFlag,
	background: backgroundFlag,
	offline: offlineFlag,
	hostedUi: hostedUiFlag,
	open: openFlag,
	reset: resetFlag,
	onDirtyStore: onDirtyStoreFlag,
	checkpointInterval: checkpointIntervalFlag,
	inMemory: inMemoryFlag,
}).pipe(
	Command.withDescription("Start the local ingest + query server (embedded ClickHouse via chDB)"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const fs = yield* FileSystem
			const projectorModules = yield* resolveProjectorModulePaths(a.projectorModules)
			const conflicts = a.inMemory
				? inMemoryConflicts({
						background: a.background,
						dataDir: Option.isSome(a.dataDir),
						reset: a.reset,
						minimumRawTelemetryRetentionDays: Option.isSome(a.minimumRawTelemetryRetentionDays),
						checkpointIntervalSet: Option.isSome(a.checkpointInterval),
						onDirtyStoreSet: Option.isSome(a.onDirtyStore),
					})
				: []
			if (conflicts.length > 0) {
				return yield* new ServerOptionError({
					source: "--in-memory",
					message: `--in-memory keeps nothing after the run, so it cannot be combined with ${Arr.join(conflicts, ", ")}`,
				})
			}
			// Acquired on the handler's scope, outside the server's: the store is
			// deleted only after chDB has closed.
			const mapleDir = dirname(defaultDataDir())
			const inMemory = a.inMemory ? yield* acquireInMemoryStore(mapleDir) : undefined
			const dataDir = inMemory?.dataDir ?? resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			const discoveryPath =
				inMemory === undefined
					? serverDiscoveryPath(dataDir)
					: inMemoryDiscoveryPath(mapleDir, process.pid)
			const startFailuresKey = inMemory === undefined ? dataDir : inMemoryStartFailuresKey(mapleDir)
			const guardStart = guardStartFailures(startFailuresKey, {
				detachedChild: pidHandoverFrom() !== undefined,
			})
			const onDirtyStore = Option.getOrElse(a.onDirtyStore, (): DirtyStorePolicy => "fail")
			const checkpointIntervalArg = Option.getOrElse(
				a.checkpointInterval,
				() => CHECKPOINT_INTERVAL_DEFAULT,
			)
			// A rejected flag or env var fails identically on every supervisor restart,
			// so it is deduped and backed off like the store refusals below.
			const options = yield* Effect.gen(function* () {
				const bindHost = yield* validatedHost("--host / MAPLE_LOCAL_BIND_HOST", a.host)
				const auth = yield* Effect.fromResult(remoteAuthFromEnv(process.env)).pipe(
					Effect.mapError(
						(error) => new ServerOptionError({ source: error.source, message: error.message }),
					),
				)
				// Rejected up front, before anything is opened: a typo that quietly fell
				// back to the default (or worse, to off) would reintroduce the data loss
				// the refresh loop exists to prevent.
				const checkpointInterval = parseCheckpointInterval(checkpointIntervalArg)
				if (checkpointInterval === "invalid") {
					return yield* new ServerOptionError({
						source: "--checkpoint-interval",
						message:
							`invalid --checkpoint-interval: ${checkpointIntervalArg}; ` +
							"expected a duration like 45s, 30m or 2h, or `off`",
					})
				}
				// Same-origin bundled UI is the default to avoid browser Private Network Access
				// prompts; `--hosted-ui` opts into the auto-updating `local.maple.dev` UI
				// unless `--offline` was also passed explicitly.
				const offline = a.offline || !a.hostedUi
				const hostedUiUrl = offline ? undefined : yield* remoteUiUrl()
				const advertiseHostEnv = yield* optionalEnvString("MAPLE_LOCAL_ADVERTISE_HOST")
				const advertiseHost = yield* validatedHost(
					"--advertise-host / MAPLE_LOCAL_ADVERTISE_HOST",
					resolveAdvertiseHost(Option.getOrUndefined(a.advertiseHost), advertiseHostEnv, bindHost),
				)
				return { bindHost, auth, checkpointInterval, offline, hostedUiUrl, advertiseHost }
			}).pipe(guardStart)
			if (options === undefined) return
			const { bindHost, auth, checkpointInterval, offline, hostedUiUrl, advertiseHost } = options
			const explicitPort = Option.getOrUndefined(a.port)
			const initialPort = explicitPort ?? DEFAULT_LOCAL_PORT
			const scope = commandScope({ dataDir, port: initialPort, host: bindHost })
			const pidPath = serverPidPath(dataDir)

			yield* adoptSidecars(dataDir)
			// An older maple running this custom store only knows the legacy PID file.
			if (ownsLegacySidecars(dataDir)) {
				const legacy = yield* readPidSnapshot(legacySidecarPath(dataDir, SERVER_PID_NAME))
				const owner = Option.isSome(legacy) ? yield* pidOwner(legacy.value) : STALE_PID
				if (owner.kind === "live") return yield* alreadyRunning(scope)(owner.pid)
			}

			// Everything below runs under the PID claim. Its finalizers run in
			// reverse registration order on SIGINT/SIGTERM (`BunRuntime.runMain`
			// interrupts the fiber parked on `Effect.never`): stop the checkpoint
			// refresh (awaiting any child), remove the discovery file, stop the
			// listener, close chDB, release the PID file, print "stopped".
			return yield* Effect.scoped(
				Effect.gen(function* () {
					// Only announce "stopped" if we actually started: a startup failure
					// also unwinds this scope.
					let started = false
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => {
							if (started) process.stderr.write(`\n${green("✓")} maple stopped\n`)
						}),
					)

					yield* stopOnTerminalClose(process.stdout.isTTY === true)

					// Claimed FIRST, before any reconcile, reset, wipe or restore: a
					// second concurrent start must be refused before it can read this
					// start's open sentinel as "dirty" and act on a live store. A
					// `start -d` parent keeps the claim until its child takes it over.
					yield* Effect.acquireRelease(
						claimPidFileExclusive(pidPath, {
							handoverFrom: pidHandoverFrom(),
							busy: alreadyRunning(scope),
						}),
						() => releasePidFile(pidPath),
					)
					// Holding the claim, any discovery file left behind is a dead server's.
					yield* removeStaleDiscovery(discoveryPath)

					// A taken port fails when explicitly requested via `--port`, before touching the
					// store. When using the default port (4318), fall back to an available port if busy.
					let targetPort = initialPort
					if (explicitPort !== undefined) {
						yield* ensurePortFree(bindHost, explicitPort)
					} else {
						const defaultFree = yield* ensurePortFree(bindHost, DEFAULT_LOCAL_PORT).pipe(
							Effect.as(true),
							Effect.catchIf(
								(err) => err.code === "EADDRINUSE",
								() => Effect.succeed(false),
							),
						)
						if (!defaultFree) {
							// Preflight binding port 0 on `bindHost` before store recovery/reset.
							yield* ensurePortFree(bindHost, 0)
							targetPort = 0
							yield* Effect.sync(() =>
								process.stderr.write(
									dim(
										`◌ port ${DEFAULT_LOCAL_PORT} on ${bindHost} is in use; picking an available port automatically\n`,
									),
								),
							)
						}
					}

					// The detached child owns initialization and recovery under the handed-over
					// PID claim. The parent must not reset a store before that child validates
					// its modules (which can behave differently in a fresh process).
					if (a.background) {
						if (targetPort === 0) {
							const probe = Bun.serve({
								hostname: bindHost,
								port: 0,
								fetch: () => new Response(),
							})
							targetPort = probe.port ?? DEFAULT_LOCAL_PORT
							void probe.stop(true)
						}
						return yield* startDetached({
							projectorModules,
							reset: a.reset,
							bindHost,
							advertiseHost,
							port: targetPort,
							dataDir,
							offline,
							open: a.open,
							hostedUiUrl,
							chdbConfigFile: Option.getOrUndefined(a.chdbConfigFile),
							onDirtyStore,
							minimumRawTelemetryRetentionDays: Option.getOrUndefined(
								a.minimumRawTelemetryRetentionDays,
							),
							checkpointInterval: checkpointIntervalArg,
							scope,
							authLine: authSummary(auth, bindHost),
						})
					}

					// Validate executable modules under the PID claim, before reconciliation,
					// migration abandonment, reset or dirty-store recovery can change data.
					const projectors = yield* loadProjectorModules(projectorModules)

					// A restore transaction lives beside dataDir and must be reconciled
					// before reset, compatibility, dirty-store, or directory creation logic.
					yield* reconcileCheckpointRecovery(dataDir)

					const migrationIncomplete = yield* localMigrationIsIncomplete(dataDir).pipe(
						Effect.mapError(
							(error) =>
								new LocalStoreMigrationError({
									dataDir,
									phase: "read-journal",
									message: `cannot read the local migration journal: ${describeError(error)}`,
								}),
						),
					)
					if (migrationIncomplete && !a.reset) {
						return yield* new LocalStoreMigrationError({
							dataDir,
							phase: "resume",
							message:
								`the local store at ${prettyPath(dataDir)} has an unfinished schema migration; ` +
								`ordinary startup stays fail-closed. Resume it with ` +
								`\`${bold(mapleCommand("schema migrate --yes", scope))}\`. If it cannot proceed and ` +
								`has not started promotion, \`${bold(mapleCommand("schema abandon --yes", scope))}\` ` +
								`returns to the source store and quarantines the staged target.`,
						})
					}
					if (migrationIncomplete) {
						yield* abandonLocalStoreMigration(dataDir).pipe(
							Effect.mapError(
								(error) =>
									new LocalStoreMigrationError({
										dataDir,
										phase: "preserve",
										message: `could not preserve the unfinished migration before reset: ${describeError(error)}`,
									}),
							),
						)
					}

					if (a.reset) {
						const { preserved } = yield* resetLiveStorePreservingCheckpoints(dataDir)
						yield* reportPreserved(preserved.length, scope)
					}

					// Sampled HERE, not at the point of use: `ensureInitialCheckpoint` runs
					// after `startServer`, and by then chDB has bootstrapped its schema into
					// dataDir, so every store looks like it holds data.
					const storeHadLiveData = yield* storeHasLiveData(dataDir)

					yield* fs.makeDirectory(dataDir, { recursive: true })

					// The same gate the embedded runtime runs; this one adds recovery and
					// command hints. An unclean store is recovered per policy, then re-checked.
					const refuse = (blocker: StoreBlocker) =>
						Effect.gen(function* () {
							switch (blocker.kind) {
								case "newer-schema":
									// A downgrade: the store is not stale, this build is.
									return yield* new LocalStoreFromNewerMapleError({
										dataDir,
										storeSchemaVersion: blocker.storeSchemaVersion,
										currentSchemaVersion: CURRENT_LOCAL_SCHEMA.version,
										message:
											`the local store at ${prettyPath(dataDir)} was written by a newer maple ` +
											`(schema v${blocker.storeSchemaVersion}; this maple ${MAPLE_VERSION} supports up to ` +
											`v${CURRENT_LOCAL_SCHEMA.version}). Nothing was changed. Reinstall a maple newer than ` +
											`${MAPLE_VERSION} with \`${bold("maple update")}\` (or \`${bold("brew upgrade maple")}\`), ` +
											`or a specific release with \`${bold("maple update --tag <version>")}\`.`,
									})
								case "incompatible":
									// Re-loading its persisted materialized views crashes the C++ runtime
									// natively (SIGTRAP), which we cannot catch.
									return yield* new LocalStoreIncompatibleError({
										dataDir,
										storeBuild: blocker.found,
										currentBuild: blocker.current,
										message: `${
											`the local store at ${prettyPath(dataDir)} is incompatible with this build's chDB ` +
											`(store: ${blocker.found}; build: ${blocker.current}); loading it would crash chDB. ` +
											`If a newer maple wrote it, reinstall that one (\`${bold("maple update")}\`). ` +
											`Otherwise wipe it with \`${bold(mapleCommand("reset", scope))}\`, or start fresh via ` +
											`\`${bold(mapleCommand("start --reset", scope))}\`.`
										}${
											// The marker is a sidecar beside the data dir, so a volume mounted at
											// the data dir itself loses it on every container re-creation.
											blocker.found === UNVERSIONED_STORE
												? ` The version marker lives beside the data dir (${prettyPath(storeMarkerPath(dataDir))}); ` +
													`if ${prettyPath(dataDir)} is a mounted volume, mount its parent directory instead.`
												: ""
										}`,
									})
								case "dirty": {
									const availability = yield* checkpointAvailability(dataDir)
									return yield* new LocalStoreDirtyError({
										dataDir,
										policy: "fail",
										checkpointAvailable: availability.available,
										message:
											`the local store at ${prettyPath(dataDir)} was not cleanly closed. ` +
											dirtyStoreRecoveryAdvice(availability, scope),
									})
								}
								case "schema-stale":
									// `CREATE … IF NOT EXISTS` is a no-op on existing tables, so an older
									// store can't be evolved in place; never delete telemetry silently.
									return yield* new LocalStoreSchemaStaleError({
										dataDir,
										message:
											`the local store at ${prettyPath(dataDir)} was built from a different schema identity. ` +
											`Maple preserved it and its checkpoints. Inspect the supported path with ` +
											`\`${bold(mapleCommand("schema plan", scope))}\`; run ` +
											`\`${bold(mapleCommand("schema migrate --yes", scope))}\` when the printed ` +
											`preservation envelope is acceptable. If no path is registered, use the explicit ` +
											`destructive \`${bold(mapleCommand("start --reset", scope))}\` or ` +
											`\`${bold(mapleCommand("reset --yes", scope))}\`.`,
									})
							}
						})

					// A store left "open" (the previous server died without running its close
					// finalizer) may be inconsistent: reopening it can crash chDB natively.
					// (`--reset` already wiped above, so the marker is gone.)
					const blocker = yield* storeBlocker(dataDir)
					if (blocker?.kind === "dirty" && onDirtyStore !== "fail") {
						if (onDirtyStore === "restore-checkpoint") {
							const availability = yield* checkpointAvailability(dataDir)
							if (!availability.available) {
								return yield* new LocalStoreDirtyError({
									dataDir,
									policy: "restore-checkpoint",
									checkpointAvailable: false,
									message: `${
										`the local store at ${prettyPath(dataDir)} was not cleanly closed and ` +
										`--on-dirty-store=restore-checkpoint cannot proceed. `
									}${dirtyStoreRecoveryAdvice(availability, scope)}`,
								})
							}
							yield* Effect.sync(() =>
								process.stderr.write(
									amber(
										"⚠ the local store was left inconsistent by an unclean shutdown; " +
											"restoring the last checkpoint\n",
									),
								),
							)
							const restored = yield* restoreCheckpoint(dataDir)
							yield* Effect.sync(() =>
								process.stderr.write(
									`${green("✓")} restored checkpoint; quarantined dirty store at ${prettyPath(restored.quarantinePath)}\n`,
								),
							)
						} else {
							yield* Effect.sync(() =>
								process.stderr.write(
									amber(
										"⚠ the local store was left inconsistent by an unclean shutdown; " +
											"explicit wipe selected, discarding live telemetry while preserving checkpoints\n",
									),
								),
							)
							const { preserved } = yield* resetLiveStorePreservingCheckpoints(dataDir)
							yield* reportPreserved(preserved.length, scope)
							yield* fs.makeDirectory(dataDir, { recursive: true })
						}
						const recovered = yield* storeBlocker(dataDir)
						if (recovered !== undefined) return yield* refuse(recovered)
					} else if (blocker !== undefined) return yield* refuse(blocker)

					const requestedRetentionDays = Option.getOrUndefined(a.minimumRawTelemetryRetentionDays)
					// No backups config in memory: nothing is ever checkpointed.
					const chdbConfigFile = yield* resolveChdbConfigFile(
						dataDir,
						Option.getOrUndefined(a.chdbConfigFile),
						{ backups: inMemory === undefined },
					)

					yield* Effect.sync(() =>
						process.stderr.write(
							dim(`◌ opening chDB at ${prettyPath(dataDir)} (bootstrapping schema)…\n`),
						),
					)
					const assets = yield* resolveUiAssets

					const { port: boundPort } = yield* startServer({
						hostname: bindHost,
						browserHosts: Array.from(
							new Set(
								Arr.map(
									[bindHost, connectionHostForBindHost(bindHost), advertiseHost],
									canonicalUrlHostname,
								),
							),
						),
						// None when offline: only the same-origin bundled UI is trusted.
						...Option.match(Option.fromUndefinedOr(hostedUiUrl), {
							onNone: () => undefined,
							onSome: (hostedUiUrl) => ({ corsOrigin: hostedUiOrigin(hostedUiUrl) }),
						}),
						advertiseHost,
						port: targetPort,
						dataDir,
						...Option.match(Option.fromUndefinedOr(chdbConfigFile), {
							onNone: () => undefined,
							onSome: (chdbConfigFile) => ({ configFile: chdbConfigFile }),
						}),
						...Option.match(Option.fromUndefinedOr(requestedRetentionDays), {
							onNone: () => undefined,
							onSome: (requestedRetentionDays) => ({
								minimumRawTelemetryRetentionDays: requestedRetentionDays,
							}),
						}),
						...Option.match(Option.fromUndefinedOr(assets), {
							onNone: () => undefined,
							onSome: (assets) => ({ assets }),
						}),
						auth,
						projectors,
						telemetryLayer: TelemetryLayer,
					})
					started = true
					yield* clearStartFailures(startFailuresKey)

					const bindAddr = serverUrl(bindHost, boundPort)
					const connectAddr = serverUrl(advertiseHost, boundPort)
					const probeAddr = serverProbeUrl(bindHost, boundPort)
					const boundScope = commandScope({ dataDir, port: boundPort, host: bindHost })

					// Non-fatal: it only helps other CLI processes find a non-default port.
					if (inMemory !== undefined) {
						yield* fs
							.makeDirectory(dirname(discoveryPath), { recursive: true })
							.pipe(Effect.ignore)
					}
					const startedAt = yield* Effect.map(DateTime.now, DateTime.formatIso)
					yield* Effect.acquireRelease(
						durableJson(discoveryPath, {
							pid: process.pid,
							url: probeAddr,
							dataDir,
							startedAt,
						} satisfies ServerDiscovery).pipe(
							Effect.mapError(stateFileError(discoveryPath, "write")),
							Effect.catch((error) =>
								Effect.sync(() => process.stderr.write(dim(`◌ ${error.message}\n`))),
							),
						),
						() => removeDiscoveryFor(discoveryPath, process.pid),
					)

					// Default: send users to the auto-updating UI on local.maple.dev (it
					// reaches this binary on loopback via the encoded ?port=). --offline:
					// serve the bundled UI from this origin (only when one is embedded).
					const dashboardUrl =
						hostedUiUrl === undefined
							? assets !== undefined
								? `${connectAddr}/`
								: undefined
							: hostedDashboardUrl(hostedUiUrl, boundPort)
					yield* Effect.sync(() => {
						process.stderr.write(
							startBanner(
								bindAddr,
								connectAddr,
								dataDir,
								dashboardUrl,
								offline,
								boundScope,
								authSummary(auth, bindHost),
								inMemory,
							),
						)
						if (a.open && dashboardUrl !== undefined) {
							openUrlInBrowser(dashboardUrl)
						}
					})

					const target: CheckpointTarget = {
						dataDir,
						host: connectionHostForBindHost(bindHost),
						port: boundPort,
						scope: boundScope,
					}
					// After the banner, never before it: the server is already listening
					// and the user has their URL. See `ensureInitialCheckpoint`.
					if (inMemory !== undefined) return yield* Effect.never
					const initialTakenAt = yield* ensureInitialCheckpoint(target, storeHadLiveData)

					// Forked into this scope AFTER the server, so shutdown stops it (and
					// waits out any checkpoint child) before the listener and chDB close.
					if (checkpointInterval !== undefined) {
						yield* Effect.forkScoped(
							checkpointRefreshLoop(target, checkpointInterval, initialTakenAt),
						)
					}

					return yield* Effect.never
				}),
			).pipe(guardStart)
		}, Effect.scoped),
	),
)

/**
 * How long `maple stop` waits for the server to exit after SIGTERM, and how
 * often it checks. The exiting server flushes telemetry with its own 3s bound
 * and then closes chDB, around 3.5s on a warm laptop, so this leaves headroom
 * for a loaded CI runner.
 */
const STOP_TIMEOUT_MS = 15_000
const STOP_POLL_MS = 100
/** A checkpoint in progress holds the server's JS thread in `BACKUP` and the
 *  shutdown waits for its child, so stop keeps waiting while one runs. */
const STOP_CHECKPOINT_TIMEOUT_MS = Num.multiply(15, 60_000)

/** Does a server that answers for this store report `pid`? The positive
 *  identity check, preferred over the process start-time heuristic. */
const statusConfirmsPid = (
	dataDir: string,
	pid: number,
	scope: CommandScope,
): Effect.Effect<boolean, never, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const discovery = yield* readDiscovery(serverDiscoveryPath(dataDir))
		const probeHost = scope.host ?? (yield* configuredBindHost)
		const urls = [
			...(Option.isSome(discovery) && discovery.value.pid === pid ? [discovery.value.url] : []),
			serverProbeUrl(probeHost, scope.port ?? DEFAULT_LOCAL_PORT),
		]
		const match = yield* Effect.findFirst(urls, (url) =>
			Effect.map(
				fetchLocalStatus(url, "1 second"),
				(status) => Option.isSome(status) && status.value.pid === pid,
			),
		)
		return Option.isSome(match)
	})

export const stop = Command.make("stop", { dataDir: dataDirFlag }).pipe(
	Command.withDescription("Stop a running `maple start` server"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const dataDir = resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			const scope = commandScope({ dataDir })
			const located = yield* locatePidFile(dataDir)

			if (Option.isNone(located)) {
				yield* removeStaleDiscovery(serverDiscoveryPath(dataDir))
				return yield* new ServerStateError({
					message: `maple is not running for ${prettyPath(dataDir)} (no PID file found)`,
				})
			}
			const { path: pidPath, snapshot } = located.value
			const owner = yield* pidOwner(snapshot)
			if (owner.kind === "stale") {
				const current = yield* readPidSnapshot(pidPath)
				if (Option.isSome(current) && sameSnapshot(current.value, snapshot)) {
					yield* ignoreFailure(() => unlinkSync(pidPath))
				}
				if (snapshot.pid !== undefined)
					yield* removeDiscoveryFor(serverDiscoveryPath(dataDir), snapshot.pid)
				return yield* new ServerStateError({
					message: `maple is not running for ${prettyPath(dataDir)} (stale PID file, cleaned up)`,
				})
			}
			const pid = owner.pid

			// After a crash or reboot the PID may belong to anything. Signal it
			// only once it is provably the server that wrote the file.
			const confirmed = (yield* statusConfirmsPid(dataDir, pid, scope)) || owner.verified
			if (!confirmed) {
				return yield* new ServerStateError({
					message:
						`PID ${pid} from ${prettyPath(pidPath)} is alive, but maple could not verify it is the ` +
						`server for ${prettyPath(dataDir)}, so it was not signalled. If it is, stop it with \`kill ${pid}\`.`,
				})
			}

			const checkpointRunning = maintenanceInProgress(dataDir)
			const signalled = yield* Effect.try({
				try: () => {
					process.kill(pid, "SIGTERM")
					return true
				},
				catch: (error) =>
					new ServerStateError({ message: `could not signal PID ${pid}: ${describeError(error)}` }),
			}).pipe(Effect.orElseSucceed(() => false))
			yield* Effect.sync(() =>
				process.stderr.write(
					dim(
						`◌ stopping maple (PID ${pid})` +
							(checkpointRunning
								? "; a checkpoint is in progress, waiting for it to end (a copy still running is cancelled)"
								: ""),
					),
				),
			)

			interface StopWait {
				readonly elapsed: number
				readonly deadline: number
				readonly waitingNoted: boolean
			}
			// Tail recursion through flatMap keeps a long checkpoint wait stack-flat.
			const waitForExit = (wait: StopWait): Effect.Effect<void, ServerStopTimeoutError> =>
				Effect.gen(function* () {
					const { elapsed } = wait
					yield* Effect.sleep(`${STOP_POLL_MS} millis`)
					if (!isProcessAlive(pid)) return Option.none<StopWait>()
					// One dot per half-second regardless of the poll rate.
					if (Num.remainder(elapsed, 500) === 0)
						yield* Effect.sync(() => process.stderr.write(dim(".")))
					const busy = maintenanceInProgress(dataDir)
					// The ordinary budget restarts once a running checkpoint releases the lock.
					const deadline = busy ? Num.sum(elapsed, STOP_TIMEOUT_MS) : wait.deadline
					if (busy && !wait.waitingNoted) {
						yield* Effect.sync(() =>
							process.stderr.write(
								dim(
									"\n◌ a checkpoint is in progress, waiting for it to end (a copy still running is cancelled)",
								),
							),
						)
					}
					if (elapsed >= Num.ReducerMin.combine(deadline, STOP_CHECKPOINT_TIMEOUT_MS)) {
						yield* Effect.sync(() => process.stderr.write("\n"))
						return yield* new ServerStopTimeoutError({
							pid,
							timeoutMs: busy ? STOP_CHECKPOINT_TIMEOUT_MS : STOP_TIMEOUT_MS,
							message: busy
								? `maple (PID ${pid}) is still ending a checkpoint and exits after that; ` +
									`run \`${mapleCommand("stop", scope)}\` again to keep waiting.`
								: `maple did not stop within ${Num.divideUnsafe(STOP_TIMEOUT_MS, 1000)}s. As a last resort, ` +
									`\`kill -9 ${pid}\`; the next start will then find the store not cleanly closed.`,
						})
					}
					return Option.some({
						elapsed: Num.sum(elapsed, STOP_POLL_MS),
						deadline,
						waitingNoted: wait.waitingNoted || busy,
					})
				}).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: waitForExit })))
			if (signalled)
				yield* waitForExit({ elapsed: 0, deadline: STOP_TIMEOUT_MS, waitingNoted: checkpointRunning })

			const current = yield* readPidSnapshot(pidPath)
			if (Option.isSome(current) && current.value.pid === pid)
				yield* ignoreFailure(() => unlinkSync(pidPath))
			yield* removeDiscoveryFor(serverDiscoveryPath(dataDir), pid)
			yield* Effect.sync(() => process.stderr.write(`\n${green("✓")} maple stopped\n`))
		}),
	),
)

export const reset = Command.make("reset", { dataDir: dataDirFlag, yes: yesFlag }).pipe(
	Command.withDescription(
		"Delete live chDB data while preserving checkpoints so the next start bootstraps fresh",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const dataDir = resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			const scope = commandScope({ dataDir })
			yield* adoptSidecars(dataDir)

			yield* refuseIfRunning(dataDir, runningRefusal(scope))

			// Deleting a store is irreversible: require explicit confirmation, and
			// exit non-zero without it so `maple reset && maple start` stops here.
			if (!a.yes) {
				return yield* new ServerStateError({
					message:
						`This permanently deletes live telemetry at ${bold(prettyPath(dataDir))}.\n` +
						`The checkpoint registry under its backups directory is preserved.\n` +
						`Re-run with ${bold(mapleCommand("reset --yes", scope))} to confirm.`,
				})
			}

			return yield* Effect.scoped(
				Effect.gen(function* () {
					// Held for the whole reset so no `start` can open the store mid-wipe.
					yield* Effect.acquireRelease(
						claimPidFileExclusive(serverPidPath(dataDir), { busy: runningRefusal(scope) }),
						() => releasePidFile(serverPidPath(dataDir)),
					)
					const abandonedMigration = yield* abandonLocalStoreMigration(dataDir).pipe(
						Effect.mapError(
							(error) =>
								new LocalStoreMigrationError({
									dataDir,
									phase: "preserve",
									message: `could not preserve the unfinished migration before reset: ${describeError(error)}`,
								}),
						),
					)
					const { preserved } = yield* resetLiveStorePreservingCheckpoints(dataDir)
					yield* Effect.sync(() =>
						process.stderr.write(
							`${green("✓")} reset: cleared live data at ${prettyPath(dataDir)}\n` +
								(abandonedMigration === null
									? ""
									: `${dim("  migration")} preserved at ${prettyPath(abandonedMigration)}\n`),
						),
					)
					yield* reportPreserved(preserved.length, scope)
				}),
			)
		}),
	),
)

export const checkpoint = Command.make("checkpoint", {
	dataDir: dataDirFlag,
	host: checkpointHost,
	port: checkpointPort,
}).pipe(
	Command.withDescription("Create and validate a restorable checkpoint of the local chDB store"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const dataDir = resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			// Without --port, target the server this store's discovery file names, so a
			// store started on a non-default port is checkpointed without repeating it.
			const discovered = Option.isSome(a.port)
				? Option.none<URL>()
				: yield* readDiscovery(serverDiscoveryPath(dataDir)).pipe(
						Effect.map(
							Option.flatMap((found) =>
								isProcessAlive(found.pid) && URL.canParse(found.url)
									? Option.some(new URL(found.url))
									: Option.none(),
							),
						),
					)
			const target = {
				host: Option.match(discovered, {
					onNone: () => connectionHostForBindHost(a.host),
					onSome: (url) => Str.replace(/^\[(.*)\]$/, "$1")(url.hostname),
				}),
				port: Option.getOrElse(a.port, () =>
					Option.match(discovered, {
						onNone: () => DEFAULT_LOCAL_PORT,
						onSome: (url) => Number(url.port || DEFAULT_LOCAL_PORT),
					}),
				),
			}
			const result = yield* createCheckpoint({ dataDir, ...target }).pipe(
				Effect.catchTag("@maple/cli/CheckpointCreateError", (error) =>
					Effect.gen(function* () {
						// A server that recorded itself and then dropped the backup is a real failure.
						if (error.stage !== "backup" || Option.isSome(discovered)) return yield* error
						const url = serverUrl(target.host, target.port)
						const status = yield* fetchLocalStatus(url, "1 second")
						if (Option.isSome(status)) return yield* error
						return yield* new ServerStateError({
							message:
								`maple is not running for ${prettyPath(dataDir)} (nothing answered at ${url}). ` +
								`The running server takes the checkpoint: start it with ` +
								`\`${mapleCommand("start", commandScope({ dataDir }))}\`, then try again.`,
						})
					}),
				),
			)
			// Status on stderr like every lifecycle command; stdout is reserved for
			// machine output (`--format json`).
			if (jsonFormatRequested()) {
				return yield* writeJson({
					checkpointId: result.checkpointId,
					path: result.path,
					validation: result.manifest.validation,
				})
			}
			yield* Effect.sync(() =>
				process.stderr.write(
					`${green("✓")} checkpoint created\n` +
						`  ${dim("id")}        ${result.checkpointId}\n` +
						`  ${dim("path")}      ${prettyPath(result.path)}\n` +
						`  ${dim("traces")}    ${result.manifest.validation.traces}\n` +
						`  ${dim("logs")}      ${result.manifest.validation.logs}\n` +
						`  ${dim("metrics")}   ${result.manifest.validation.metricsSum}\n` +
						`  ${dim("views")}     ${result.manifest.validation.materializedViews}\n`,
				),
			)
		}),
	),
)

export const restore = Command.make("restore", {
	dataDir: dataDirFlag,
	checkpointId: checkpointIdFlag,
	yes: yesFlag,
}).pipe(
	Command.withDescription("Restore the local chDB store from the last promoted checkpoint"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const dataDir = resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			const scope = commandScope({ dataDir })
			yield* adoptSidecars(dataDir)

			yield* refuseIfRunning(dataDir, runningRefusal(scope))

			const rawCheckpointId = Option.getOrUndefined(a.checkpointId)
			const checkpointId = yield* Effect.try({
				try: () => (rawCheckpointId === undefined ? "current" : parseCheckpointId(rawCheckpointId)),
				catch: (error) =>
					new ServerOptionError({ source: "--checkpoint-id", message: describeError(error) }),
			})

			if (!a.yes) {
				const confirm = mapleCommand(
					`restore --yes${rawCheckpointId === undefined ? "" : ` --checkpoint-id ${checkpointId}`}`,
					scope,
				)
				return yield* new ServerStateError({
					message:
						`This replaces the local store at ${bold(prettyPath(dataDir))} with ` +
						`${rawCheckpointId === undefined ? "the last checkpoint" : `checkpoint ${checkpointId}`}.\n` +
						`The existing store is moved aside for quarantine, not deleted.\n` +
						`Re-run with ${bold(confirm)} to confirm.`,
				})
			}

			return yield* Effect.scoped(
				Effect.gen(function* () {
					yield* Effect.acquireRelease(
						claimPidFileExclusive(serverPidPath(dataDir), { busy: runningRefusal(scope) }),
						() => releasePidFile(serverPidPath(dataDir)),
					)
					// Finish a restore a crash interrupted BEFORE looking for checkpoints:
					// between its two renames the registry is not at dataDir/backups, and
					// this would report "no checkpoint" for a store that has one.
					yield* reconcileCheckpointRecovery(dataDir)

					// Fail fast, and legibly, when there is nothing to restore.
					const availability = yield* checkpointAvailability(dataDir)
					if (!availability.available) {
						return yield* new CheckpointUnavailableError({
							dataDir,
							reason: availability.reason,
							message:
								availability.reason === "none"
									? `no checkpoint exists under ${prettyPath(dataDir)}; nothing to restore. ` +
										`Checkpoints are created by \`${bold(mapleCommand("checkpoint", scope))}\` while the server is running. ` +
										`To start over from an unreadable store, use \`${bold(mapleCommand("start --reset", scope))}\`.`
									: availability.reason === "other_build"
										? `the last checkpoint under ${prettyPath(dataDir)} (${availability.checkpointId}) was taken by another maple build: ${availability.detail}. ` +
											(availability.restoreWith === null
												? `Start over with \`${bold(mapleCommand("start --reset", scope))}\`.`
												: `Restore it with maple ${availability.restoreWith} (\`${bold(mapleCommand(`update --tag v${availability.restoreWith}`, scope))}\`), ` +
													`or start over with \`${bold(mapleCommand("start --reset", scope))}\`.`)
										: `the checkpoint registry under ${prettyPath(dataDir)} is unusable: ${availability.detail}. ` +
											`Preserve it for inspection, or start over with \`${bold(mapleCommand("start --reset", scope))}\`.`,
						})
					}

					const result = yield* restoreCheckpoint(dataDir, checkpointId)
					if (jsonFormatRequested()) {
						return yield* writeJson({
							checkpointId: result.checkpointId,
							quarantinePath: result.quarantinePath,
							validation: result.validation,
						})
					}
					yield* Effect.sync(() =>
						process.stderr.write(
							`${green("✓")} restored checkpoint\n` +
								`  ${dim("id")}         ${result.checkpointId}\n` +
								`  ${dim("quarantine")} ${prettyPath(result.quarantinePath)}\n` +
								`  ${dim("traces")}     ${result.validation.traces}\n` +
								`  ${dim("logs")}       ${result.validation.logs}\n` +
								`  ${dim("metrics")}    ${result.validation.metricsSum}\n` +
								`  ${dim("views")}      ${result.validation.materializedViews}\n`,
						),
					)
				}),
			)
		}),
	),
)
