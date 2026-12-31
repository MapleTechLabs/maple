import { Number as Num, Effect, Option, Array as Arr, String as Str } from "effect"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Argument from "effect/cli/Argument"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { createArchiveGeneration, runArchiveReconciliation } from "@maple/local-server/archives/generation"
import {
	type ArchiveListing,
	listActiveGenerations,
	activeParquetPaths,
	rebuildCatalogWithMaintenanceLock,
	verifyActiveGenerations,
} from "@maple/local-server/archives/listing"
import { runArchiveGc } from "@maple/local-server/archives/gc"
import { resolveArchiveTuning, tuningRecord } from "@maple/local-server/archives/config"
import { DEFAULT_LOCAL_PORT } from "@maple/local-server/local-address"
import {
	ARCHIVE_SIGNALS,
	isArchiveSignalName,
	type ArchiveSignalName,
} from "@maple/local-server/archives/signals"
import { expireArchiveDay, readRetiredDayLedger, retireLiveDay } from "@maple/local-server/archives/retention"
import { validateRangeDate } from "@maple/local-server/archives/paths"
import { maintenanceOperation } from "@maple/local-server/checkpoints"
import { amber, bold, dim, green, red } from "../lib/style"
import { ArchiveError } from "@maple/local-server/archives/errors"
import { debugLog } from "../lib/debug"
import { jsonFormatRequested, writeJson } from "./json-output"

const defaultDataDir = (): string => join(homedir(), ".maple", "data")
const defaultArchiveDir = (): string => join(homedir(), ".maple", "archive")
const defaultScratchRoot = (): string => join(homedir(), ".maple", "scratch")

const prettyPath = (p: string): string => {
	const home = homedir()
	return Str.startsWith(home)(p) ? `~${Str.slice(home.length)(p)}` : p
}

const dataDirFlag = Flag.optional(
	Flag.String("data-dir").pipe(
		Flag.withDescription("Embedded ClickHouse data directory (default: ~/.maple/data)"),
	),
)

const archiveDirFlag = Flag.optional(
	Flag.String("archive-dir").pipe(
		Flag.withDescription("Archive root directory for Parquet generations (default: ~/.maple/archive)"),
	),
)

const scratchRootFlag = Flag.optional(
	Flag.String("scratch-root").pipe(
		Flag.withDescription("Root for restored-checkpoint scratch instances (default: ~/.maple/scratch)"),
	),
)

const checkpointIdFlag = Flag.optional(
	Flag.String("checkpoint-id").pipe(
		Flag.withDescription("Archive from one immutable checkpoint ID instead of the selected current"),
	),
)

const dryRunFlag = Flag.Boolean("dry-run").pipe(
	Flag.withDescription("Report the exact planned actions without modifying any archive state"),
	Flag.withDefault(false),
)

const allowShrinkFlag = Flag.Boolean("allow-shrink").pipe(
	Flag.withDescription(
		"Let a generation with fewer rows than the active one supersede it (refused by default)",
	),
	Flag.withDefault(false),
)

const gcApplyFlag = Flag.Boolean("apply").pipe(
	Flag.withDescription("Delete the planned generations (without this flag gc is a dry run)"),
	Flag.withDefault(false),
)

const applyFlag = Flag.Boolean("apply").pipe(
	Flag.withDescription("Apply the destructive operation (omitting this flag is a non-mutating refusal)"),
	Flag.withDefault(false),
)

const localPortFlag = Flag.Int("port").pipe(
	Flag.withDescription("Private Maple local-query port"),
	Flag.withDefault(DEFAULT_LOCAL_PORT),
)

const sealingLagHoursFlag = Flag.Int("sealing-lag-hours").pipe(
	Flag.withDescription("Hours after UTC midnight before a completed day may be retired"),
	Flag.withDefault(24),
)

const keepFlag = Flag.Int("keep").pipe(
	Flag.withDescription(
		"Newest superseded generations to retain per signal/range (default 1; 0 reclaims all superseded)",
	),
	Flag.withDefault(1),
)

const configFlag = Flag.optional(
	Flag.String("config").pipe(
		Flag.withDescription("Ignored: archive tuning is fixed. Accepted so older scripts keep working"),
	),
)

const rangeDateArgument = Argument.String("range-date").pipe(
	Argument.withDescription("UTC day to seal as YYYY-MM-DD"),
)

const signalArgument = Argument.String("signal").pipe(
	Argument.withDescription(
		`One of: ${Arr.join(
			Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
			", ",
		)}`,
	),
)

const outputFlag = Flag.Literals("output", ["summary", "paths", "json"]).pipe(
	Flag.withDescription(
		"summary (default) or paths (active Parquet paths for DuckDB); json is a deprecated alias of the global --format json",
	),
	Flag.withDefault("summary" as const),
)

/** Resolve the archive and scratch roots from flags, falling back to defaults. */
const resolveRoots = (
	dataDirOpt: Option.Option<string>,
	archiveDirOpt: Option.Option<string>,
	scratchRootOpt: Option.Option<string>,
): { dataDir: string; archiveDir: string; scratchRoot: string } => ({
	dataDir: resolve(Option.getOrUndefined(dataDirOpt) ?? defaultDataDir()),
	archiveDir: resolve(Option.getOrUndefined(archiveDirOpt) ?? defaultArchiveDir()),
	scratchRoot: resolve(Option.getOrUndefined(scratchRootOpt) ?? defaultScratchRoot()),
})

export const archiveCreate = Command.make("create", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	scratchRoot: scratchRootFlag,
	checkpointId: checkpointIdFlag,
	config: configFlag,
	allowShrink: allowShrinkFlag,
	rangeDate: rangeDateArgument,
	signal: signalArgument,
}).pipe(
	Command.withDescription(
		"Seal one UTC day of one signal into a validated Parquet archive generation from a checkpoint",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			if (!isArchiveSignalName(a.signal)) {
				return yield* new ArchiveError({
					message: `unknown signal '${a.signal}'; expected one of ${Arr.join(
						Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
						", ",
					)}`,
				})
			}
			const rangeDate = yield* validateRangeDate(a.rangeDate)
			const { dataDir, archiveDir, scratchRoot } = resolveRoots(a.dataDir, a.archiveDir, a.scratchRoot)
			const ledger = yield* readRetiredDayLedger(dataDir)
			if (Arr.some(ledger.retiredDays, (day) => day.rangeDate === rangeDate)) {
				return yield* new ArchiveError({
					message: `refusing archive create: UTC day ${rangeDate} is permanently retired`,
				})
			}
			const checkpointId = Option.getOrUndefined(a.checkpointId)
			// Tuning is fixed. A calibration config from an older release is never read.
			const ignoredConfig = Option.getOrUndefined(a.config)
			if (ignoredConfig !== undefined) {
				yield* Effect.sync(() =>
					debugLog(`archive create: ignoring --config ${ignoredConfig}; archive tuning is fixed`),
				)
			}
			const tuning = yield* resolveArchiveTuning({ archiveDir, scratchRoot })
			yield* Effect.sync(() =>
				process.stderr.write(
					`${amber("⟳")} archiving ${bold(a.signal)} for ${bold(rangeDate)} ` +
						`from ${prettyPath(dataDir)}\n`,
				),
			)
			const createContext = yield* Effect.context()
			const result = yield* maintenanceOperation({
				operation: "archive.create",
				try: () =>
					Effect.runPromiseWith(createContext)(
						createArchiveGeneration(
							dataDir,
							archiveDir,
							a.signal,
							rangeDate,
							tuning,
							checkpointId ?? "current",
							{},
							{ allowShrink: a.allowShrink },
						),
					),
				catch: (error) =>
					new ArchiveError({ message: error instanceof Error ? error.message : String(error) }),
			})
			const effective =
				`t=${tuning.writerThreads} rg=${tuning.rowGroupRows} ` +
				`msr=${tuning.maxShardRows} msb=${tuning.maxShardBytes} ` +
				`tc=${tuning.targetChunkBytes} reserve=${tuning.minFreeSpaceReserve}`
			debugLog("archive create effective tuning", effective)
			if (jsonFormatRequested()) {
				return yield* writeJson({
					...result,
					archiveDir,
					scratchRoot,
					tuning: tuningRecord(tuning),
				})
			}
			yield* Effect.sync(() =>
				process.stdout.write(
					`${
						`${green("✓")} archive generation sealed\n` +
						`  ${dim("signal")}       ${result.signal}\n` +
						`  ${dim("range")}        ${result.rangeStart}\n` +
						`  ${dim("generation")}   ${result.generationId}\n` +
						`  ${dim("shards")}       ${result.shardCount}\n` +
						`  ${dim("rows")}         ${result.archivedRowCount}\n` +
						`  ${dim("archive-dir")}  ${prettyPath(archiveDir)}\n` +
						`  ${dim("scratch-root")} ${prettyPath(scratchRoot)}\n`
					}${result.superseded ? `  ${dim("superseded")} ${result.superseded}\n` : ""}`,
				),
			)
		}),
	),
)

const signalFlag = Flag.optional(
	Flag.String("signal").pipe(
		Flag.withDescription(
			`One of: ${Arr.join(
				Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
				", ",
			)}`,
		),
	),
)

const unknownSignal = (signal: string) =>
	new ArchiveError({
		message: `unknown signal '${signal}'; expected one of ${Arr.join(
			Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
			", ",
		)}`,
	})

/** The listing narrowed to one signal: a malformed range of another does not stop it. */
export const listingOf = (listing: ArchiveListing, signal: ArchiveSignalName): ArchiveListing => ({
	...listing,
	active: Arr.filter(listing.active, (summary) => summary.signal === signal),
	signals: Arr.filter(listing.signals, (name) => name === signal),
	errors: Arr.filter(listing.errors, (error) => error.signal === signal),
})

export const archiveList = Command.make("list", {
	archiveDir: archiveDirFlag,
	output: outputFlag,
	signal: signalFlag,
}).pipe(
	Command.withDescription(
		"List active archive metadata and Parquet shard paths without hashing shard contents",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const archiveDir = Option.getOrUndefined(a.archiveDir) ?? defaultArchiveDir()
			const signal = Option.getOrUndefined(a.signal)
			if (signal !== undefined && !isArchiveSignalName(signal)) return yield* unknownSignal(signal)
			const json = a.output === "json" || (a.output === "summary" && jsonFormatRequested())
			if (a.output === "paths") {
				if (signal === undefined) {
					return yield* new ArchiveError({
						message: `--output paths requires --signal; expected one of ${Arr.join(
							Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
							", ",
						)}`,
					})
				}
				const paths = yield* activeParquetPaths(archiveDir, signal).pipe(
					Effect.mapError(
						(error) =>
							new ArchiveError({
								operation: "list paths",
								message: error.message,
								cause: error.stack,
							}),
					),
				)
				yield* Effect.sync(() =>
					process.stdout.write(
						`${Arr.join(
							Arr.map(paths, (p) => `"${p}"`),
							",",
						)}\n`,
					),
				)
				return
			}
			const everySignal = yield* listActiveGenerations(archiveDir).pipe(
				Effect.mapError(
					(error) =>
						new ArchiveError({ operation: "list", message: error.message, cause: error.stack }),
				),
			)
			const listing = signal === undefined ? everySignal : listingOf(everySignal, signal)
			if (json) return yield* writeJson(listing)
			if (listing.errors.length > 0) {
				const detail = Arr.join(
					Arr.map(
						listing.errors,
						(error) => `${error.signal}/${error.rangeStart || "(root)"}: ${error.error}`,
					),
					"; ",
				)
				return yield* new ArchiveError({
					operation: "list summary",
					message: `refusing archive summary because ${listing.errors.length} malformed range(s) were found: ${detail}`,
				})
			}
			if (listing.active.length === 0) {
				yield* Effect.sync(() =>
					process.stderr.write(
						`No active ${signal === undefined ? "" : `${signal} `}archive generations in ${prettyPath(archiveDir)}\n`,
					),
				)
				return
			}
			const lines = Arr.map(
				listing.active,
				(summary) =>
					`  ${dim(Str.padEnd(34)(summary.signal))} ${summary.rangeStart}  ` +
					`${Str.padStart(10)(summary.archivedRowCount.toString())} rows  ` +
					`${summary.shardCount} shards  ${Str.slice(0, 8)(summary.generationId)}`,
			)
			yield* Effect.sync(() =>
				process.stdout.write(
					`${green("✓")} ${listing.active.length} active generation(s) in ${prettyPath(archiveDir)} ` +
						`(metadata only; run 'maple archive verify' for SHA-256)\n${Arr.join(lines, "\n")}\n`,
				),
			)
		}),
	),
)

export const archiveVerify = Command.make("verify", {
	archiveDir: archiveDirFlag,
	signal: signalFlag,
}).pipe(
	Command.withDescription("Stream and SHA-256 verify active archive shards with bounded memory"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const archiveDir = Option.getOrUndefined(a.archiveDir) ?? defaultArchiveDir()
			const signalOpt = Option.getOrUndefined(a.signal)
			if (signalOpt !== undefined && !isArchiveSignalName(signalOpt))
				return yield* unknownSignal(signalOpt)
			const result = yield* verifyActiveGenerations(archiveDir, signalOpt)
			if (result.generationCount === 0)
				return yield* new ArchiveError({
					message: `nothing to verify: no active ${signalOpt === undefined ? "" : `${signalOpt} `}archives in ${prettyPath(archiveDir)}. Check --archive-dir`,
				})
			if (jsonFormatRequested()) return yield* writeJson(result)
			yield* Effect.sync(() =>
				process.stdout.write(
					`${green("✓")} verified ${result.shardCount} active shard(s) across ` +
						`${result.generationCount} generation(s) (${formatBytes(result.verifiedBytes)})\n`,
				),
			)
		}),
	),
)

export const archiveRebuild = Command.make("rebuild", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	signal: signalArgument,
}).pipe(
	Command.withDescription("Rebuild a signal's catalog.jsonl from authoritative generation manifests"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			if (!isArchiveSignalName(a.signal)) {
				return yield* new ArchiveError({
					message: `unknown signal '${a.signal}'; expected one of ${Arr.join(
						Arr.map(ARCHIVE_SIGNALS, (s) => s.name),
						", ",
					)}`,
				})
			}
			const dataDir = resolve(Option.getOrUndefined(a.dataDir) ?? defaultDataDir())
			const archiveDir = resolve(Option.getOrUndefined(a.archiveDir) ?? defaultArchiveDir())
			const signalName: ArchiveSignalName = a.signal
			const context = yield* Effect.context()
			const entries = yield* maintenanceOperation({
				operation: "archive.rebuild_catalog",
				try: () =>
					Effect.runPromiseWith(context)(
						rebuildCatalogWithMaintenanceLock(dataDir, archiveDir, signalName, randomUUID()),
					),
				catch: (error) =>
					new ArchiveError({
						operation: "rebuild catalog",
						message: error instanceof Error ? error.message : String(error),
						cause: error instanceof Error ? error.stack : undefined,
					}),
			})
			if (jsonFormatRequested()) return yield* writeJson({ signal: a.signal, entries })
			yield* Effect.sync(() =>
				process.stdout.write(
					`${green("✓")} rebuilt ${a.signal} catalog with ${entries.length} generation(s)\n`,
				),
			)
		}),
	),
)

export const archiveReconcile = Command.make("reconcile", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	scratchRoot: scratchRootFlag,
	dryRun: dryRunFlag,
}).pipe(
	Command.withDescription(
		"Reconcile an interrupted archive create or gc operation to its intended state without a fresh export",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const { dataDir, archiveDir, scratchRoot } = resolveRoots(a.dataDir, a.archiveDir, a.scratchRoot)
			// Both modes go through the locked runArchiveReconciliation: dry-run returns the plan
			// without mutating; apply takes the maintenance lock, so it never races create/GC
			// planning or pointer/catalog repair.
			const reconcileContext = yield* Effect.context()
			const decision = yield* maintenanceOperation({
				operation: "archive.reconcile",
				try: () =>
					Effect.runPromiseWith(reconcileContext)(
						runArchiveReconciliation(dataDir, archiveDir, scratchRoot, { dryRun: a.dryRun }),
					),
				catch: (error) =>
					new ArchiveError({ message: error instanceof Error ? error.message : String(error) }),
			})
			const renderDecision = (d: typeof decision): string => {
				if (d.kind === "NoOp") return `${green("✓")} reconcile: no active operation\n`
				if (d.kind === "FailClosed") return `${red("!")} FAIL CLOSED: ${d.reason}\n`
				const id = "operationId" in d ? d.operationId : ""
				const mig = "migrationRequired" in d && d.migrationRequired ? " (migrate v2)" : ""
				return `${green("✓")} reconcile ${d.kind}: ${id}${mig}\n`
			}
			if (decision.kind !== "FailClosed" && jsonFormatRequested()) {
				return yield* writeJson({ dryRun: a.dryRun, archiveDir, decision })
			}
			if (a.dryRun) {
				if (decision.kind === "FailClosed") {
					return yield* new ArchiveError({ message: Str.trim(renderDecision(decision)) })
				}
				yield* Effect.sync(() =>
					process.stdout.write(
						`${amber("◌")} dry-run reconcile\n${renderDecision(decision)}  ${dim("archive")}   ${prettyPath(archiveDir)}\n  ${dim("note")}     no archive state is modified\n`,
					),
				)
				return
			}
			if (decision.kind === "FailClosed") {
				return yield* new ArchiveError({ message: Str.trim(renderDecision(decision)) })
			}
			yield* Effect.sync(() =>
				process.stderr.write(
					`${amber("⟳")} reconciling interrupted archive operation in ${prettyPath(archiveDir)}\n`,
				),
			)
			yield* Effect.sync(() => process.stdout.write(renderDecision(decision)))
		}),
	),
)

export const archiveGc = Command.make("gc", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	scratchRoot: scratchRootFlag,
	keep: keepFlag,
	dryRun: dryRunFlag,
	apply: gcApplyFlag,
}).pipe(
	Command.withDescription(
		"Plan reclaiming superseded archive generations, keeping the newest N per signal/range (default 1); --apply deletes",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			if (!Number.isSafeInteger(a.keep) || a.keep < 0) {
				return yield* new ArchiveError({
					message: `invalid --keep value: ${a.keep} (must be a non-negative integer)`,
				})
			}
			const { dataDir, archiveDir, scratchRoot } = resolveRoots(a.dataDir, a.archiveDir, a.scratchRoot)
			// Deleting published generations is destructive, so like expire and
			// retire-live it happens only with --apply; --dry-run always wins.
			const dryRun = a.dryRun || !a.apply
			const gcContext = yield* Effect.context()
			const result = yield* maintenanceOperation({
				operation: "archive.gc",
				try: () =>
					Effect.runPromiseWith(gcContext)(
						runArchiveGc({ dataDir, archiveDir, scratchRoot, keep: a.keep, dryRun }),
					),
				catch: (error) =>
					new ArchiveError({ message: error instanceof Error ? error.message : String(error) }),
			})
			const { plan } = result
			if (jsonFormatRequested()) return yield* writeJson({ dryRun, ...result })
			if (dryRun) {
				yield* Effect.sync(() =>
					process.stdout.write(
						`${
							`${amber("◌")} dry-run gc: would delete ${plan.deleteSet.length} generation(s), ` +
							`reclaim ${formatBytes(plan.reclaimableBytes)}\n` +
							`  ${dim("keep")}        ${plan.keep} newest superseded per range\n`
						}${
							plan.deleteSet.length === 0
								? `  ${dim("note")}      nothing to reclaim\n`
								: Arr.join(
										Arr.map(
											plan.deleteSet,
											(c) =>
												`  ${dim("delete")}    ${c.signal}/${c.rangeStart}/${c.generationId} (${formatBytes(c.bytes)})`,
										),
										"\n",
									) + "\n"
						}${
							Num.sum(plan.excludedSignals.length, plan.excludedRanges.length) === 0
								? ""
								: `${red("!")} ${Num.sum(plan.excludedSignals.length, plan.excludedRanges.length)} range(s)/signal(s) excluded (over-retained)\n`
						}${
							plan.deleteSet.length === 0 || a.dryRun
								? ""
								: `  ${dim("next")}      re-run with ${bold("--apply")} to delete them\n`
						}`,
					),
				)
				return
			}
			yield* Effect.sync(() =>
				process.stdout.write(
					`${green("✓")} gc complete: deleted ${result.deleted.length} generation(s), ` +
						`reclaimed ${formatBytes(plan.reclaimableBytes)}\n` +
						`  ${dim("kept")}        ${plan.keep} newest superseded per range\n`,
				),
			)
		}),
	),
)

export const archiveExpire = Command.make("expire", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	scratchRoot: scratchRootFlag,
	rangeDate: rangeDateArgument,
	apply: applyFlag,
}).pipe(
	Command.withDescription(
		"Expire one archived UTC day across all six signals, once retire-live has deleted its live rows",
	),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			if (!a.apply)
				return yield* new ArchiveError({ message: "refusing archive expiration without --apply" })
			const roots = resolveRoots(a.dataDir, a.archiveDir, a.scratchRoot)
			const context = yield* Effect.context()
			yield* maintenanceOperation({
				operation: "archive.expire_day",
				try: () =>
					Effect.runPromiseWith(context)(
						expireArchiveDay({
							dataDir: roots.dataDir,
							archiveDir: roots.archiveDir,
							scratchRoot: roots.scratchRoot,
							rangeDate: a.rangeDate,
						}),
					),
				catch: (error) =>
					new ArchiveError({ message: error instanceof Error ? error.message : String(error) }),
			})
			if (jsonFormatRequested()) return yield* writeJson({ expired: a.rangeDate })
			yield* Effect.sync(() =>
				process.stdout.write(`${green("✓")} expired archive day ${a.rangeDate}\n`),
			)
		}),
	),
)

export const archiveRetireLive = Command.make("retire-live", {
	dataDir: dataDirFlag,
	archiveDir: archiveDirFlag,
	scratchRoot: scratchRootFlag,
	rangeDate: rangeDateArgument,
	port: localPortFlag,
	sealingLagHours: sealingLagHoursFlag,
	apply: applyFlag,
}).pipe(
	Command.withDescription("Remove one UTC day from live raw tables after complete archive verification"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			if (!a.apply)
				return yield* new ArchiveError({ message: "refusing live retirement without --apply" })
			const roots = resolveRoots(a.dataDir, a.archiveDir, a.scratchRoot)
			const context = yield* Effect.context()
			yield* maintenanceOperation({
				operation: "archive.retire_day",
				try: () =>
					Effect.runPromiseWith(context)(
						retireLiveDay({
							dataDir: roots.dataDir,
							archiveDir: roots.archiveDir,
							scratchRoot: roots.scratchRoot,
							rangeDate: a.rangeDate,
							port: a.port,
							sealingLagHours: a.sealingLagHours,
						}),
					),
				catch: (error) =>
					new ArchiveError({ message: error instanceof Error ? error.message : String(error) }),
			})
			if (jsonFormatRequested()) return yield* writeJson({ retired: a.rangeDate })
			yield* Effect.sync(() => process.stdout.write(`${green("✓")} retired live day ${a.rangeDate}\n`))
		}),
	),
)

const formatBytes = (bytes: number): string => {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < Num.multiply(1024, 1024)) return `${Num.divideUnsafe(bytes, 1024).toFixed(1)} KiB`
	if (bytes < Num.multiply(Num.multiply(1024, 1024), 1024))
		return `${Num.divideUnsafe(bytes, Num.multiply(1024, 1024)).toFixed(1)} MiB`
	return `${Num.divideUnsafe(bytes, Num.multiply(Num.multiply(1024, 1024), 1024)).toFixed(2)} GiB`
}

export const archive = Command.make("archive").pipe(
	Command.withDescription("Manage local Parquet telemetry archives exported from immutable checkpoints"),
	Command.withSubcommands([
		archiveCreate,
		archiveList,
		archiveVerify,
		archiveRebuild,
		archiveReconcile,
		archiveGc,
		archiveExpire,
		archiveRetireLive,
	]),
)
