// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { describe, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { sha256File } from "@maple/local-server/checkpoint-digest"
import { DateTime, Clock, Duration, Effect, Exit, Option, Tracer, Array as Arr, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert"
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
	assertCheckpointRootSafe,
	type CheckpointId,
	type CheckpointOperationId,
	type CheckpointQuarantineId,
	checkpointAvailability,
	checkpointRoot,
	checkpointSnapshotDir,
	checkpointStatePath,
	checkpointFailuresPath,
	checkpointRefreshBackoff,
	createCheckpoint,
	formatCheckpointRefreshBackoff,
	isMissingBackupConfigurationError,
	listPreservedCheckpointPins,
	maintenanceOperation,
	releasePreservedCheckpoints,
	sweepUnreferencedCheckpoints,
	LocalQueryError,
	newCheckpointId,
	newCheckpointOperationId,
	newCheckpointQuarantineId,
	parseCheckpointManifest,
	postCheckpointBackup,
	parseCheckpointState,
	readCheckpointState,
	reconcileCheckpointRecovery,
	reconcileCheckpointOperations,
	resetTransactionPath,
	resetLiveStorePreservingCheckpoints,
	type RestoreRecoveryFaults,
	resolveCheckpoint,
	restoreDataPath,
	restoreQuarantinePath,
	restoreRootPath,
	restoreTransactionPath,
	retireCheckpointIfEligible,
	validateCheckpointDataDir,
	writeBackupConfig,
} from "@maple/local-server/checkpoints"
import {
	durableWrite,
	isUnsupportedDirectorySyncError,
	syncDirectory,
	syncTree,
} from "@maple/local-server/durable-files"
import { SCHEMA_FINGERPRINT } from "@maple/local-server/schema-identity"
import { storeMarkerPath, storeOpenMarkerPath } from "@maple/local-server/store-version"
import { CHDB_VERSION, MAPLE_VERSION } from "@maple/local-server/version"
import { eventingControlSnapshotPath } from "@maple/local-server/eventing/control-store"
import { openStore, runAsync } from "./eventing-test-support"

const withDataDir = async (run: (dataDir: string) => Promise<void> | void): Promise<void> => {
	const parent = mkdtempSync(join(tmpdir(), "maple-checkpoint-test-"))
	const dataDir = join(parent, "data")
	mkdirSync(dataDir, { recursive: true })
	try {
		await run(dataDir)
	} finally {
		rmSync(parent, { recursive: true, force: true })
	}
}

const manifest = (
	checkpointId: CheckpointId,
	operationId = newCheckpointOperationId(),
	sourceDataDir = "/tmp/maple-data",
): Record<string, unknown> => ({
	formatVersion: 1,
	checkpointId,
	operationId,
	mapleVersion: MAPLE_VERSION,
	chdbVersion: CHDB_VERSION,
	schemaFingerprint: SCHEMA_FINGERPRINT,
	createdAt: "2026-01-01T00:00:00.000Z",
	sourceDataDir,
	backupRelativePath: `snapshots/${checkpointId}/backup`,
	backupBytes: 123,
	validation: {
		validatedAt: "2026-01-01T00:00:01.000Z",
		traces: 1,
		logs: 2,
		metricsSum: 3,
		metricsGauge: 4,
		metricsHistogram: 5,
		metricsExponentialHistogram: 6,
		materializedViews: 33,
	},
})

describe("fresh-process checkpoint reopen probe", () => {
	it("rejects a non-normalized or relative data directory before opening chDB", () => {
		throws(() => validateCheckpointDataDir("relative/data"), /normalized absolute data directory/)
	})
})

const writeSnapshot = (
	dataDir: string,
	checkpointId: CheckpointId,
	operationId = newCheckpointOperationId(),
	overrides: Record<string, unknown> = {},
): void => {
	const snapshot = checkpointSnapshotDir(dataDir, checkpointId)
	mkdirSync(join(snapshot, "backup"), { recursive: true })
	writeFileSync(join(snapshot, "backup", "data.bin"), "backup")
	const value = { ...manifest(checkpointId, operationId, dataDir), backupBytes: 6, ...overrides }
	writeFileSync(join(snapshot, "manifest.json"), `${JSON.stringify(value)}\n`)
}

// A manifest an older build wrote: structurally sound, not restorable here.
const OLDER_BUILD_SCHEMA = { schemaFingerprint: "5642766fc2dced4f" }

const writeState = (
	dataDir: string,
	current: CheckpointId,
	previous: CheckpointId | null = null,
	revision = newCheckpointOperationId(),
): void => {
	mkdirSync(checkpointRoot(dataDir), { recursive: true })
	writeFileSync(
		checkpointStatePath(dataDir),
		`${JSON.stringify({
			formatVersion: 1,
			revision,
			current,
			previous,
			committedAt: "2026-01-01T00:00:02.000Z",
		})}\n`,
	)
}

const writeCheckpointOperation = (
	dataDir: string,
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
	phase: "intent" | "backup-complete" | "manifest-complete" | "pointer-complete" | "retention-complete",
	base: {
		readonly revision: CheckpointOperationId | null
		readonly current: CheckpointId | null
		readonly previous: CheckpointId | null
	} = { revision: null, current: null, previous: null },
): string => {
	const dir = join(checkpointRoot(dataDir), "operations", `checkpoint-${operationId}`)
	mkdirSync(dir, { recursive: true })
	writeFileSync(
		join(dir, "intent.json"),
		`${JSON.stringify({
			formatVersion: 1,
			operationId,
			checkpointId,
			baseRevision: base.revision,
			baseCurrent: base.current,
			basePrevious: base.previous,
			phase,
			startedAt: "2026-01-01T00:00:00.000Z",
		})}\n`,
	)
	return dir
}

const restoreValidation = {
	validatedAt: "2026-01-01T00:00:01.000Z",
	traces: 1,
	logs: 2,
	metricsSum: 3,
	metricsGauge: 4,
	metricsHistogram: 5,
	metricsExponentialHistogram: 6,
	materializedViews: 33,
}

const writeRestoreTransaction = (
	dataDir: string,
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
	quarantineId: CheckpointQuarantineId,
	phase: "intent" | "restore-ready" | "old-quarantined" | "new-live" | "markers-committed",
	extra: Record<string, unknown> = {},
): void => {
	writeFileSync(
		restoreTransactionPath(dataDir),
		`${JSON.stringify({
			formatVersion: 1,
			operationId,
			checkpointId,
			quarantineId,
			phase,
			createdAt: "2026-01-01T00:00:00.000Z",
			validation: phase === "intent" ? null : restoreValidation,
			...extra,
		})}\n`,
	)
}

const writeRestoreReady = (
	dataDir: string,
	operationId: CheckpointOperationId,
	checkpointId: CheckpointId,
): void => {
	const restoreData = restoreDataPath(dataDir, operationId)
	mkdirSync(restoreData, { recursive: true })
	writeFileSync(
		join(restoreData, ".maple-restore-ready.json"),
		`${JSON.stringify({ formatVersion: 1, operationId, checkpointId })}\n`,
	)
}

describe("writeBackupConfig", () => {
	it("writes restrictive runtime and escaped restore configurations", async () => {
		await withDataDir((dataDir) => {
			const runtimePath = join(dataDir, "runtime.xml")
			writeBackupConfig(runtimePath)
			const runtime = readFileSync(runtimePath, "utf8")
			ok(Str.includes("<allowed_disk>default</allowed_disk>")(runtime))
			ok(Str.includes("<allowed_path>backups</allowed_path>")(runtime))
			strictEqual(lstatSync(runtimePath).mode & 0o777, 0o600)

			const restorePath = join(dataDir, "restore.xml")
			writeBackupConfig(restorePath, join(dataDir, "source & <store>"))
			const restore = readFileSync(restorePath, "utf8")
			ok(Str.includes("<allowed_disk>src</allowed_disk>")(restore))
			ok(Str.includes("source &amp; &lt;store&gt;")(restore))
		})
	})
})

describe("checkpoint IDs and strict parsers", () => {
	it("accepts a complete manifest and rejects ID, path, compatibility, and count corruption", () => {
		const id = newCheckpointId()
		strictEqual(parseCheckpointManifest(manifest(id), id).checkpointId, id)
		// Provenance only: a data dir moved as a whole keeps its checkpoints.
		strictEqual(parseCheckpointManifest(manifest(id, undefined, "/tmp/moved-away"), id).checkpointId, id)
		throwsMessage(
			() => parseCheckpointManifest(manifest(id, undefined, "relative/data"), id),
			/must be absolute/,
		)
		const wrong = newCheckpointId()
		ok(wrong !== id)
		throwsMessage(() => parseCheckpointManifest(manifest(id), wrong), /does not match/)
		// A pattern-shaped but impossible day would make the retained-days comparison throw later.
		const withRetainedOn = (countedOn: string) => {
			const base = manifest(id)
			return {
				...base,
				validation: { ...(base.validation as object), retained: { countedOn, tables: {} } },
			}
		}
		strictEqual(parseCheckpointManifest(withRetainedOn("2026-02-28"), id).checkpointId, id)
		throws(() => parseCheckpointManifest(withRetainedOn("2026-99-99"), id))
		throws(() => parseCheckpointManifest(withRetainedOn("2026-02-30"), id))
		throwsMessage(
			() => parseCheckpointManifest({ ...manifest(id), backupRelativePath: "../escape" }, id),
			/backup path/,
		)
		throwsMessage(
			() => parseCheckpointManifest({ ...manifest(id), chdbVersion: "v0.0.0" }, id),
			/version mismatch/,
		)
		throwsMessage(
			() =>
				parseCheckpointManifest({
					...manifest(id),
					validation: { ...(manifest(id).validation as object), logs: -1 },
				}),
			/validation.*logs|greater than or equal to 0/s,
		)
	})

	it("accepts versioned current/previous state and rejects malformed selection", () => {
		const current = newCheckpointId()
		const previous = newCheckpointId()
		const revision = newCheckpointOperationId()
		deepStrictEqual(
			parseCheckpointState({
				formatVersion: 1,
				revision,
				current,
				previous,
				committedAt: "2026-01-01T00:00:00.000Z",
			}),
			{
				formatVersion: 1,
				revision,
				current,
				previous,
				committedAt: "2026-01-01T00:00:00.000Z",
			},
		)
		throwsMessage(
			() =>
				parseCheckpointState({
					formatVersion: 1,
					revision,
					current,
					previous: current,
					committedAt: "2026-01-01T00:00:00.000Z",
				}),
			/must differ/,
		)
		throwsMessage(
			() =>
				parseCheckpointState({
					formatVersion: 99,
					revision,
					current,
					previous: null,
					committedAt: "2026-01-01T00:00:00.000Z",
				}),
			/unsupported/,
		)
	})
})

describe("checkpoint snapshot hashing", () => {
	it("hashes a multi-chunk snapshot while allowing the event loop to progress", async () => {
		await withDataDir(async (dataDir) => {
			const path = join(dataDir, "snapshot.bin")
			const bytes = Buffer.alloc(2 * 1024 * 1024 + 17)
			for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251
			writeFileSync(path, bytes)
			const expected = createHash("sha256").update(bytes).digest("hex")
			let yielded = false
			const immediate = setImmediate(() => {
				yielded = true
			})
			try {
				strictEqual(await sha256File(path), expected)
				ok(yielded, "snapshot hashing must yield while reading the file")
			} finally {
				clearImmediate(immediate)
			}
		})
	})

	it("propagates file-open/read failures while hashing", async () => {
		await withDataDir(async (dataDir) => {
			await rejects(sha256File(join(dataDir, "missing.bin")), /ENOENT/)
			await rejects(sha256File(dataDir), /EISDIR/)
		})
	})
})

describe("checkpoint state resolution", () => {
	it("binds a version-2 checkpoint to its eventing control snapshot", async () => {
		await withDataDir(async (dataDir) => {
			const checkpointId = newCheckpointId()
			const operationId = newCheckpointOperationId()
			const snapshot = checkpointSnapshotDir(dataDir, checkpointId)
			mkdirSync(join(snapshot, "backup"), { recursive: true })
			writeFileSync(join(snapshot, "backup", "data.bin"), "backup")

			const store = await openStore(dataDir)
			const controlPath = eventingControlSnapshotPath(dataDir, checkpointId)
			const controlValidation = await runAsync(store.backupTo(controlPath))
			await store.close()
			const controlBytes = readFileSync(controlPath)
			writeFileSync(
				join(snapshot, "manifest.json"),
				`${JSON.stringify({
					...manifest(checkpointId, operationId, dataDir),
					formatVersion: 2,
					backupBytes: 6,
					controlRelativePath: `snapshots/${checkpointId}/control.sqlite`,
					controlBytes: controlBytes.byteLength,
					controlSha256: createHash("sha256").update(controlBytes).digest("hex"),
					controlValidation,
				})}\n`,
			)
			writeState(dataDir, checkpointId)
			strictEqual((await resolveCheckpoint(dataDir)).manifest.formatVersion, 2)

			const corrupted = Buffer.from(controlBytes)
			corrupted.writeUInt8((corrupted.at(-1) ?? 0) ^ 1, corrupted.length - 1)
			writeFileSync(controlPath, corrupted)
			await rejects(resolveCheckpoint(dataDir), /digest mismatch|quick_check failed/)
		})
	})

	it("resolves immutable current, previous, and explicit IDs", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			const previous = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeSnapshot(dataDir, previous)
			writeState(dataDir, current, previous)

			const state = await readCheckpointState(dataDir)
			strictEqual(state.current, current)
			strictEqual((await resolveCheckpoint(dataDir, "current")).checkpointId, current)
			strictEqual((await resolveCheckpoint(dataDir, "previous")).checkpointId, previous)
			strictEqual((await resolveCheckpoint(dataDir, previous)).checkpointId, previous)
		})
	})

	it("keeps the registry readable when an older build wrote its previous checkpoint", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			const stale = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeSnapshot(dataDir, stale, undefined, OLDER_BUILD_SCHEMA)
			writeState(dataDir, current, stale)

			// The registry, and restore of `current`, both still work.
			strictEqual((await readCheckpointState(dataDir)).previous, stale)
			deepStrictEqual(await Effect.runPromise(checkpointAvailability(dataDir)), {
				available: true,
				checkpointId: current,
			})
			// Restoring the stale one itself is still refused by the build gate.
			await rejects(resolveCheckpoint(dataDir, "previous"), /checkpoint schema mismatch/)
			strictEqual(
				(await resolveCheckpoint(dataDir, "previous", undefined, "registry")).checkpointId,
				stale,
			)
		})
	})

	it("reports a current checkpoint from another build as that, not as absent or corrupt", async () => {
		await withDataDir(async (dataDir) => {
			const stale = newCheckpointId()
			writeSnapshot(dataDir, stale, undefined, OLDER_BUILD_SCHEMA)
			writeState(dataDir, stale)
			const availability = await Effect.runPromise(checkpointAvailability(dataDir))
			strictEqual(availability.available, false)
			strictEqual(availability.available === false && availability.reason, "other_build")
			strictEqual(
				availability.available === false &&
					availability.reason === "other_build" &&
					availability.checkpointId,
				stale,
			)
			match(
				availability.available === false && availability.reason === "other_build"
					? availability.detail
					: "",
				/checkpoint schema mismatch/,
			)
			// Same release, different schema: no version to send the user to.
			strictEqual(
				availability.available === false &&
					availability.reason === "other_build" &&
					availability.restoreWith,
				null,
			)
		})
	})

	it("fails closed for missing/malformed state, incomplete snapshots, and legacy aliases", async () => {
		await withDataDir(async (dataDir) => {
			await rejects(readCheckpointState(dataDir), /state not found/)

			mkdirSync(join(checkpointRoot(dataDir), "snapshots", newCheckpointId()), {
				recursive: true,
			})
			await rejects(readCheckpointState(dataDir), /state missing while checkpoint data exists/)

			writeFileSync(checkpointStatePath(dataDir), "{bad json")
			await rejects(readCheckpointState(dataDir), /JSON/)

			rmSync(checkpointRoot(dataDir), { recursive: true })
			mkdirSync(join(checkpointRoot(dataDir), "current"), { recursive: true })
			await rejects(readCheckpointState(dataDir), /legacy preview/)
		})
	})

	it("reports checkpoint availability so recovery advice can name a command that works", async () => {
		await withDataDir(async (dataDir) => {
			// Never checkpointed: the ordinary state, not a fault.
			deepStrictEqual(await Effect.runPromise(checkpointAvailability(dataDir)), {
				available: false,
				reason: "none",
			})

			const current = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeState(dataDir, current, null)
			deepStrictEqual(await Effect.runPromise(checkpointAvailability(dataDir)), {
				available: true,
				checkpointId: current,
			})

			// Present but unreadable state is "unusable", never silently "none".
			writeFileSync(checkpointStatePath(dataDir), "{bad json")
			const corrupt = await Effect.runPromise(checkpointAvailability(dataDir))
			strictEqual(corrupt.available, false)
			strictEqual(corrupt.available === false ? corrupt.reason : undefined, "unusable")

			// Snapshot data beside a missing state file is a fault too.
			rmSync(checkpointStatePath(dataDir))
			const orphaned = await Effect.runPromise(checkpointAvailability(dataDir))
			strictEqual(orphaned.available === false ? orphaned.reason : undefined, "unusable")
		})
	})

	it("rejects symlink roots and symlinked snapshot paths", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside")
			mkdirSync(outside)
			symlinkSync(outside, checkpointRoot(dataDir))
			throwsMessage(() => assertCheckpointRootSafe(dataDir), /symlink/)
		})
	})

	it("rejects symlinked manifest and backup leaves outside the registry", async () => {
		await withDataDir(async (dataDir) => {
			const checkpointId = newCheckpointId()
			const snapshot = checkpointSnapshotDir(dataDir, checkpointId)
			const outside = join(dirname(dataDir), "outside-checkpoint")
			mkdirSync(outside)
			writeFileSync(
				join(outside, "manifest.json"),
				`${JSON.stringify(manifest(checkpointId, newCheckpointOperationId(), dataDir))}\n`,
			)
			mkdirSync(join(outside, "backup"))
			mkdirSync(snapshot, { recursive: true })
			symlinkSync(join(outside, "manifest.json"), join(snapshot, "manifest.json"))
			symlinkSync(join(outside, "backup"), join(snapshot, "backup"))
			writeState(dataDir, checkpointId)

			await rejects(readCheckpointState(dataDir), /symlink/)
			ok(existsSync(join(outside, "manifest.json")))
			ok(existsSync(join(outside, "backup")))
		})
	})

	it("rejects nested symlinks inside an otherwise real checkpoint backup", async () => {
		await withDataDir(async (dataDir) => {
			const checkpointId = newCheckpointId()
			const outside = join(dirname(dataDir), "outside-backup.bin")
			writeFileSync(outside, "sensitive")
			writeSnapshot(dataDir, checkpointId)
			symlinkSync(outside, join(checkpointSnapshotDir(dataDir, checkpointId), "backup", "nested-link"))
			writeState(dataDir, checkpointId)

			await rejects(readCheckpointState(dataDir), /symlink/)
			strictEqual(readFileSync(outside, "utf8"), "sensitive")
		})
	})
})

describe("checkpoint reconciliation and retention", () => {
	it("deletes an exactly owned incomplete snapshot and quarantines only its operation record", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const snapshot = checkpointSnapshotDir(dataDir, checkpointId)
			mkdirSync(join(snapshot, "backup"), { recursive: true })
			writeFileSync(join(snapshot, "backup", "partial.bin"), "partial")
			writeCheckpointOperation(dataDir, operationId, checkpointId, "backup-complete")

			await reconcileCheckpointOperations(dataDir)

			ok(!existsSync(snapshot))
			const quarantineRoot = join(checkpointRoot(dataDir), "quarantine")
			const quarantines = readdirSync(quarantineRoot)
			strictEqual(quarantines.length, 1)
			// A failed refresh used to leave a full store copy here, forever.
			deepStrictEqual(readdirSync(join(quarantineRoot, Arr.getUnsafe(quarantines, 0))), ["operation"])
			ok(existsSync(join(quarantineRoot, Arr.getUnsafe(quarantines, 0), "operation", "intent.json")))
		})
	})

	it("fails closed and preserves a malformed operation", async () => {
		await withDataDir(async (dataDir) => {
			const operationDir = join(checkpointRoot(dataDir), "operations", "checkpoint-not-a-uuid")
			mkdirSync(operationDir, { recursive: true })
			writeFileSync(join(operationDir, "intent.json"), "{bad json")
			await rejects(reconcileCheckpointOperations(dataDir))
			ok(existsSync(join(operationDir, "intent.json")))
		})
	})

	it("rejects a symlinked operations root without touching its target", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside-operations")
			const sentinel = join(outside, "sentinel")
			mkdirSync(outside)
			writeFileSync(sentinel, "preserve")
			mkdirSync(checkpointRoot(dataDir), { recursive: true })
			symlinkSync(outside, join(checkpointRoot(dataDir), "operations"))

			await rejects(reconcileCheckpointOperations(dataDir), /real directory|symlink/)
			strictEqual(readFileSync(sentinel, "utf8"), "preserve")
		})
	})

	it("rejects mismatched operation directory and intent identities without mutation", async () => {
		await withDataDir(async (dataDir) => {
			const directoryId = newCheckpointOperationId()
			const intentId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const directory = writeCheckpointOperation(dataDir, directoryId, checkpointId, "backup-complete")
			const intent = JSON.parse(readFileSync(join(directory, "intent.json"), "utf8"))
			intent.operationId = intentId
			writeFileSync(join(directory, "intent.json"), `${JSON.stringify(intent)}\n`)

			await rejects(reconcileCheckpointOperations(dataDir), /identity mismatch/)
			ok(existsSync(join(directory, "intent.json")))
		})
	})

	it("publishes a completed first checkpoint after an interrupted pointer update", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			writeSnapshot(dataDir, checkpointId, operationId)
			writeCheckpointOperation(dataDir, operationId, checkpointId, "manifest-complete")

			await reconcileCheckpointOperations(dataDir)

			const state = await readCheckpointState(dataDir)
			strictEqual(state.revision, operationId)
			strictEqual(state.current, checkpointId)
			strictEqual(state.previous, null)
			ok(!existsSync(join(checkpointRoot(dataDir), "operations", `checkpoint-${operationId}`)))
		})
	})

	it("resumes a based promotion and retires only the superseded previous checkpoint", async () => {
		await withDataDir(async (dataDir) => {
			const oldCurrent = newCheckpointId()
			const oldPrevious = newCheckpointId()
			const baseRevision = newCheckpointOperationId()
			writeSnapshot(dataDir, oldCurrent)
			writeSnapshot(dataDir, oldPrevious)
			writeState(dataDir, oldCurrent, oldPrevious, baseRevision)

			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			writeSnapshot(dataDir, checkpointId, operationId)
			writeCheckpointOperation(dataDir, operationId, checkpointId, "manifest-complete", {
				revision: baseRevision,
				current: oldCurrent,
				previous: oldPrevious,
			})

			await reconcileCheckpointOperations(dataDir)

			const state = await readCheckpointState(dataDir)
			strictEqual(state.current, checkpointId)
			strictEqual(state.previous, oldCurrent)
			ok(existsSync(checkpointSnapshotDir(dataDir, oldCurrent)))
			ok(!existsSync(checkpointSnapshotDir(dataDir, oldPrevious)))
		})
	})

	it("converges after every retirement intent, data-removal, and completion boundary", async () => {
		for (const boundary of [
			"afterRetirementIntent",
			"afterRetirementRename",
			"afterRetiredSnapshotRemoval",
			"afterRetirementComplete",
		] as const) {
			await withDataDir(async (dataDir) => {
				const current = newCheckpointId()
				const previous = newCheckpointId()
				const old = newCheckpointId()
				const retirementId = newCheckpointOperationId()
				writeSnapshot(dataDir, current)
				writeSnapshot(dataDir, previous)
				writeSnapshot(dataDir, old)
				writeState(dataDir, current, previous)
				const state = await readCheckpointState(dataDir)

				await rejects(
					retireCheckpointIfEligible(dataDir, old, state, retirementId, {
						[boundary]: () => {
							throw new Error(`injected ${boundary}`)
						},
					}),
					/injected/,
				)
				const retirement = await retireCheckpointIfEligible(dataDir, old, state, retirementId)

				ok(!existsSync(checkpointSnapshotDir(dataDir, old)), boundary)
				ok(retirement !== null && existsSync(join(retirement, "complete.json")), boundary)
				ok(existsSync(checkpointSnapshotDir(dataDir, current)), boundary)
				ok(existsSync(checkpointSnapshotDir(dataDir, previous)), boundary)
			})
		}
	})

	it("retires a checkpoint an older build wrote instead of refusing every later checkpoint", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			const previous = newCheckpointId()
			const stale = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeSnapshot(dataDir, previous, undefined, OLDER_BUILD_SCHEMA)
			writeSnapshot(dataDir, stale, undefined, OLDER_BUILD_SCHEMA)
			writeState(dataDir, current, previous)
			const state = await readCheckpointState(dataDir)

			const retirement = await retireCheckpointIfEligible(dataDir, stale, state)

			ok(!existsSync(checkpointSnapshotDir(dataDir, stale)))
			ok(retirement !== null && existsSync(join(retirement, "complete.json")))
			ok(existsSync(checkpointSnapshotDir(dataDir, previous)))
		})
	})

	it("converges after every retirement cleanup and completed-operation boundary", async () => {
		for (const boundary of [
			"afterRetirementCleanupRename",
			"afterRetirementCleanupRemoval",
			"afterCompletedOperationPreserved",
		] as const) {
			await withDataDir(async (dataDir) => {
				const oldCurrent = newCheckpointId()
				const oldPrevious = newCheckpointId()
				const baseRevision = newCheckpointOperationId()
				const operationId = newCheckpointOperationId()
				const checkpointId = newCheckpointId()
				writeSnapshot(dataDir, oldCurrent)
				writeSnapshot(dataDir, oldPrevious)
				writeSnapshot(dataDir, checkpointId, operationId)
				writeState(dataDir, checkpointId, oldCurrent, operationId)
				writeCheckpointOperation(dataDir, operationId, checkpointId, "pointer-complete", {
					revision: baseRevision,
					current: oldCurrent,
					previous: oldPrevious,
				})
				let injected = false

				await rejects(
					reconcileCheckpointOperations(dataDir, {
						[boundary]: () => {
							if (injected) return
							injected = true
							throw new Error(`injected ${boundary}`)
						},
					}),
					/injected/,
				)
				await reconcileCheckpointOperations(dataDir)

				strictEqual((await readCheckpointState(dataDir)).current, checkpointId)
				ok(!existsSync(checkpointSnapshotDir(dataDir, oldPrevious)), boundary)
				ok(
					!existsSync(join(checkpointRoot(dataDir), "operations", `checkpoint-${operationId}`)),
					boundary,
				)
			})
		}
	})

	it("cleans an exactly completed retirement after the operation completion record", async () => {
		for (const keepRetirementRecord of [true, false]) {
			await withDataDir(async (dataDir) => {
				const oldCurrent = newCheckpointId()
				const oldPrevious = newCheckpointId()
				const baseRevision = newCheckpointOperationId()
				const operationId = newCheckpointOperationId()
				const checkpointId = newCheckpointId()
				writeSnapshot(dataDir, oldCurrent)
				writeSnapshot(dataDir, checkpointId, operationId)
				writeState(dataDir, checkpointId, oldCurrent, operationId)
				writeCheckpointOperation(dataDir, operationId, checkpointId, "retention-complete", {
					revision: baseRevision,
					current: oldCurrent,
					previous: oldPrevious,
				})
				const retirement = join(checkpointRoot(dataDir), "retiring", `retirement-${operationId}`)
				const interruptedCleanup = `${retirement}.cleanup-${newCheckpointId()}`
				if (keepRetirementRecord) {
					mkdirSync(retirement, { recursive: true })
					const record = {
						formatVersion: 1,
						retirementId: operationId,
						checkpointId: oldPrevious,
						stateRevision: operationId,
					}
					writeFileSync(join(retirement, "intent.json"), `${JSON.stringify(record)}\n`)
					writeFileSync(join(retirement, "complete.json"), `${JSON.stringify(record)}\n`)
				} else {
					mkdirSync(interruptedCleanup, { recursive: true })
					writeFileSync(join(interruptedCleanup, "preserve"), "completed cleanup debris")
				}

				await reconcileCheckpointOperations(dataDir)

				ok(!existsSync(retirement))
				if (!keepRetirementRecord) {
					strictEqual(
						readFileSync(join(interruptedCleanup, "preserve"), "utf8"),
						"completed cleanup debris",
					)
				}
				ok(!existsSync(join(checkpointRoot(dataDir), "operations", `checkpoint-${operationId}`)))
				strictEqual((await readCheckpointState(dataDir)).current, checkpointId)
			})
		}
	})

	it("retains current, previous, pinned, and malformed candidates; retires only proven safe", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			const previous = newCheckpointId()
			const old = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeSnapshot(dataDir, previous)
			writeSnapshot(dataDir, old)
			writeState(dataDir, current, previous)
			const state = await readCheckpointState(dataDir)

			await retireCheckpointIfEligible(dataDir, current, state)
			await retireCheckpointIfEligible(dataDir, previous, state)
			ok(existsSync(checkpointSnapshotDir(dataDir, current)))
			ok(existsSync(checkpointSnapshotDir(dataDir, previous)))

			const pinDir = join(checkpointRoot(dataDir), "pins", old)
			mkdirSync(pinDir, { recursive: true })
			writeFileSync(join(pinDir, "pin.json"), "{}")
			await retireCheckpointIfEligible(dataDir, old, state)
			ok(existsSync(checkpointSnapshotDir(dataDir, old)))

			rmSync(pinDir, { recursive: true })
			await retireCheckpointIfEligible(dataDir, old, state)
			ok(!existsSync(checkpointSnapshotDir(dataDir, old)))

			const malformed = newCheckpointId()
			writeSnapshot(dataDir, malformed)
			writeFileSync(join(checkpointSnapshotDir(dataDir, malformed), "manifest.json"), "{bad json")
			await rejects(retireCheckpointIfEligible(dataDir, malformed, state))
			ok(existsSync(checkpointSnapshotDir(dataDir, malformed)))
		})
	})
})

describe("live-store reset safety", () => {
	it("removes live chDB data and sibling markers while preserving the checkpoint registry", async () => {
		await withDataDir(async (dataDir) => {
			const checkpointId = newCheckpointId()
			writeSnapshot(dataDir, checkpointId)
			writeState(dataDir, checkpointId)
			mkdirSync(join(dataDir, "store"), { recursive: true })
			mkdirSync(join(dataDir, "control"), { recursive: true })
			mkdirSync(join(dataDir, "metadata"), { recursive: true })
			mkdirSync(join(dataDir, "tmp"), { recursive: true })
			writeFileSync(join(dataDir, "store", "part.bin"), "live")
			writeFileSync(join(dataDir, "control", "eventing.sqlite"), "live")
			writeFileSync(join(dataDir, "metadata", "table.sql"), "live")
			writeFileSync(join(dataDir, "status"), "live")
			writeFileSync(join(dataDir, "tmp", "scratch.bin"), "live")
			writeFileSync(storeMarkerPath(dataDir), "{}")
			writeFileSync(storeOpenMarkerPath(dataDir), "999\n")

			await Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir))

			strictEqual((await readCheckpointState(dataDir)).current, checkpointId)
			ok(existsSync(checkpointSnapshotDir(dataDir, checkpointId)))
			ok(!existsSync(join(dataDir, "store")))
			ok(!existsSync(join(dataDir, "control")))
			ok(!existsSync(join(dataDir, "metadata")))
			ok(!existsSync(join(dataDir, "status")))
			ok(!existsSync(join(dataDir, "tmp")))
			ok(!existsSync(storeMarkerPath(dataDir)))
			ok(!existsSync(storeOpenMarkerPath(dataDir)))
			ok(!existsSync(resetTransactionPath(dataDir)))
		})
	})

	it("fails closed before deleting live data when checkpoint infrastructure is unsafe", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside-pins")
			mkdirSync(outside)
			mkdirSync(checkpointRoot(dataDir), { recursive: true })
			symlinkSync(outside, join(checkpointRoot(dataDir), "pins"))
			mkdirSync(join(dataDir, "store"), { recursive: true })
			writeFileSync(join(dataDir, "store", "preserve.bin"), "live")

			await rejects(Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir)), /real directory/)
			strictEqual(readFileSync(join(dataDir, "store", "preserve.bin"), "utf8"), "live")
		})
	})

	it("preserves and reports unknown data-directory entries before any deletion", async () => {
		await withDataDir(async (dataDir) => {
			mkdirSync(join(dataDir, "store"), { recursive: true })
			writeFileSync(join(dataDir, "store", "preserve.bin"), "live")
			writeFileSync(join(dataDir, "user-owned.txt"), "preserve")

			await rejects(
				Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir)),
				/unrecognized data-directory entries were preserved/,
			)

			strictEqual(readFileSync(join(dataDir, "store", "preserve.bin"), "utf8"), "live")
			strictEqual(readFileSync(join(dataDir, "user-owned.txt"), "utf8"), "preserve")
			ok(!existsSync(resetTransactionPath(dataDir)))
		})
	})

	it("reconciles interruption at every reset deletion, marker, and journal boundary", async () => {
		const boundaries: ReadonlyArray<keyof RestoreRecoveryFaults> = [
			"afterResetIntent",
			"afterResetEntryRemoval",
			"afterResetLiveClearedRecord",
			"afterResetStoreMarkerRemoval",
			"afterResetOpenMarkerRemoval",
			"afterResetMarkersClearedRecord",
			"afterResetTransactionRemoval",
		]
		for (const boundary of boundaries) {
			await withDataDir(async (dataDir) => {
				const checkpointId = newCheckpointId()
				writeSnapshot(dataDir, checkpointId)
				writeState(dataDir, checkpointId)
				for (const entry of ["control", "data", "metadata", "store", "tmp"]) {
					mkdirSync(join(dataDir, entry), { recursive: true })
					writeFileSync(join(dataDir, entry, "live.bin"), "live")
				}
				writeFileSync(join(dataDir, "status"), "live")
				writeFileSync(storeMarkerPath(dataDir), "{}")
				writeFileSync(storeOpenMarkerPath(dataDir), "999\n")
				let injected = false
				const faults = {
					[boundary]: () => {
						if (injected) return
						injected = true
						throw new Error(`injected ${boundary}`)
					},
				} as RestoreRecoveryFaults

				await rejects(
					Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir, faults)),
					/injected/,
				)
				await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

				for (const entry of ["control", "data", "metadata", "status", "store", "tmp"]) {
					ok(!existsSync(join(dataDir, entry)), `${boundary}: ${entry}`)
				}
				strictEqual((await readCheckpointState(dataDir)).current, checkpointId)
				ok(!existsSync(storeMarkerPath(dataDir)), boundary)
				ok(!existsSync(storeOpenMarkerPath(dataDir)), boundary)
				ok(!existsSync(resetTransactionPath(dataDir)), boundary)
			})
		}
	})

	it("rejects malformed or escaping reset journals without mutation", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside-reset")
			mkdirSync(outside)
			writeFileSync(join(outside, "preserve"), "outside")
			writeFileSync(
				resetTransactionPath(dataDir),
				`${JSON.stringify({
					formatVersion: 1,
					operationId: newCheckpointOperationId(),
					dataDir,
					targets: ["../outside-reset"],
					phase: "intent",
					createdAt: "2026-01-01T00:00:00.000Z",
				})}\n`,
			)

			const exit = await Effect.runPromiseExit(reconcileCheckpointRecovery(dataDir))
			ok(Exit.isFailure(exit))
			const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
			ok(failure)
			strictEqual(failure._tag, "@maple/cli/CheckpointRecoveryError")
			match(failure.message, /targets|outside-reset/)
			strictEqual(readFileSync(join(outside, "preserve"), "utf8"), "outside")
			ok(existsSync(resetTransactionPath(dataDir)))
		})
	})
})

describe("live restore transaction reconciliation", () => {
	it("is a no-op when no transaction or restore debris exists", async () => {
		await withDataDir(async (dataDir) => {
			const before = readdirSync(dataDir).sort()
			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))
			deepStrictEqual(readdirSync(dataDir).sort(), before)
		})
	})

	it("preserves an interrupted pre-ready restore and leaves the old live store selected", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const quarantineId = newCheckpointQuarantineId()
			writeFileSync(join(dataDir, "old-live"), "old")
			writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "intent")
			mkdirSync(restoreDataPath(dataDir, operationId), { recursive: true })
			writeFileSync(join(restoreDataPath(dataDir, operationId), "partial"), "partial")

			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

			ok(existsSync(join(dataDir, "old-live")))
			ok(!existsSync(restoreRootPath(dataDir, operationId)))
			ok(!existsSync(restoreTransactionPath(dataDir)))
			const siblingNames = readdirSync(dirname(dataDir))
			ok(
				Arr.some(siblingNames, (name) =>
					Str.startsWith(`${basename(dataDir)}.restore-${operationId}.quarantine-`)(name),
				),
			)
			ok(
				Arr.some(siblingNames, (name) =>
					Str.startsWith(`${basename(dataDir)}.restore-transaction.json.quarantine-`)(name),
				),
			)
		})
	})

	it("resumes from restore-ready through quarantine, swap, durable markers, and completion", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const quarantineId = newCheckpointQuarantineId()
			const quarantine = restoreQuarantinePath(dataDir, operationId, quarantineId)
			writeFileSync(join(dataDir, "old-live"), "old")
			writeFileSync(storeOpenMarkerPath(dataDir), "999\n")
			writeRestoreReady(dataDir, operationId, checkpointId)
			writeFileSync(join(restoreDataPath(dataDir, operationId), "new-live"), "new")
			writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "restore-ready")

			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

			ok(existsSync(join(dataDir, "new-live")))
			ok(existsSync(join(quarantine, "old-live")))
			ok(existsSync(storeMarkerPath(dataDir)))
			ok(!existsSync(storeOpenMarkerPath(dataDir)))
			ok(!existsSync(restoreTransactionPath(dataDir)))
			ok(!existsSync(restoreRootPath(dataDir, operationId)))
			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))
		})
	})

	it("infers the recorded rename boundary from exact topology and completes idempotently", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const quarantineId = newCheckpointQuarantineId()
			const quarantine = restoreQuarantinePath(dataDir, operationId, quarantineId)
			writeFileSync(join(dataDir, "old-live"), "old")
			writeRestoreReady(dataDir, operationId, checkpointId)
			writeFileSync(join(restoreDataPath(dataDir, operationId), "new-live"), "new")
			writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "restore-ready")
			renameSync(dataDir, quarantine)

			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

			ok(existsSync(join(dataDir, "new-live")))
			ok(existsSync(join(quarantine, "old-live")))
			ok(!existsSync(restoreTransactionPath(dataDir)))
			await Effect.runPromise(reconcileCheckpointRecovery(dataDir))
		})
	})

	it("converges after interruption at every live-swap, marker, and cleanup boundary", async () => {
		const boundaries: ReadonlyArray<keyof RestoreRecoveryFaults> = [
			"afterLiveQuarantineRename",
			"afterOldQuarantinedRecord",
			"afterRestoredLiveRename",
			"afterNewLiveRecord",
			"afterStoreMarkerWrite",
			"afterOpenMarkerRemoval",
			"afterMarkersCommittedRecord",
			"afterReadyMarkerRemoval",
			"afterRestoreRootRemoval",
		]
		for (const boundary of boundaries) {
			await withDataDir(async (dataDir) => {
				const operationId = newCheckpointOperationId()
				const checkpointId = newCheckpointId()
				const quarantineId = newCheckpointQuarantineId()
				const quarantine = restoreQuarantinePath(dataDir, operationId, quarantineId)
				writeFileSync(join(dataDir, "old-live"), "old")
				writeFileSync(storeOpenMarkerPath(dataDir), "999\n")
				writeRestoreReady(dataDir, operationId, checkpointId)
				writeFileSync(join(restoreDataPath(dataDir, operationId), "new-live"), "new")
				writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "restore-ready")
				const faults = {
					[boundary]: () => {
						throw new Error(`injected ${boundary}`)
					},
				} as RestoreRecoveryFaults

				await rejects(Effect.runPromise(reconcileCheckpointRecovery(dataDir, faults)), /injected/)
				await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

				ok(existsSync(join(dataDir, "new-live")), boundary)
				ok(existsSync(join(quarantine, "old-live")), boundary)
				ok(existsSync(storeMarkerPath(dataDir)), boundary)
				ok(!existsSync(storeOpenMarkerPath(dataDir)), boundary)
				ok(!existsSync(restoreTransactionPath(dataDir)), boundary)
				ok(!existsSync(restoreRootPath(dataDir, operationId)), boundary)
			})
		}
	})

	it("moves the registry into the restored store at every boundary instead of copying it", async () => {
		const boundaries: ReadonlyArray<keyof RestoreRecoveryFaults | "none"> = [
			"none",
			"afterLiveQuarantineRename",
			"afterRestoredLiveRename",
			"afterNewLiveRecord",
			"afterStoreMarkerWrite",
			"afterMarkersCommittedRecord",
		]
		for (const boundary of boundaries) {
			await withDataDir(async (dataDir) => {
				const operationId = newCheckpointOperationId()
				const checkpointId = newCheckpointId()
				const quarantineId = newCheckpointQuarantineId()
				const quarantine = restoreQuarantinePath(dataDir, operationId, quarantineId)
				writeSnapshot(dataDir, checkpointId)
				writeState(dataDir, checkpointId)
				writeFileSync(join(dataDir, "old-live"), "old")
				writeRestoreReady(dataDir, operationId, checkpointId)
				writeFileSync(join(restoreDataPath(dataDir, operationId), "new-live"), "new")
				writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "restore-ready", {
					registry: "moved",
				})
				if (boundary !== "none") {
					const faults: RestoreRecoveryFaults = {
						[boundary]: () => {
							throw new Error(`injected ${boundary}`)
						},
					}
					await rejects(Effect.runPromise(reconcileCheckpointRecovery(dataDir, faults)), /injected/)
				}
				await Effect.runPromise(reconcileCheckpointRecovery(dataDir))

				ok(existsSync(join(dataDir, "new-live")), boundary)
				strictEqual((await readCheckpointState(dataDir)).current, checkpointId, boundary)
				// Exactly one copy: the old store keeps no registry of its own.
				ok(existsSync(join(quarantine, "old-live")), boundary)
				ok(!existsSync(join(quarantine, "backups")), boundary)
				ok(!existsSync(restoreTransactionPath(dataDir)), boundary)
			})
		}
	})

	it("fails closed when a moved registry exists in both stores", async () => {
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const quarantineId = newCheckpointQuarantineId()
			const quarantine = restoreQuarantinePath(dataDir, operationId, quarantineId)
			writeSnapshot(dataDir, checkpointId)
			writeState(dataDir, checkpointId)
			writeRestoreReady(dataDir, operationId, checkpointId)
			mkdirSync(join(restoreDataPath(dataDir, operationId), "backups"))
			writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "restore-ready", {
				registry: "moved",
			})

			await rejects(
				Effect.runPromise(reconcileCheckpointRecovery(dataDir)),
				/both the old and the restored/,
			)
			ok(existsSync(join(quarantine, "backups", "state.json")))
			ok(existsSync(restoreTransactionPath(dataDir)))
		})
	})

	it("fails closed on malformed or unrecorded restore state without deleting it", async () => {
		await withDataDir(async (dataDir) => {
			writeFileSync(restoreTransactionPath(dataDir), "{bad json")
			await rejects(Effect.runPromise(reconcileCheckpointRecovery(dataDir)))
			ok(existsSync(restoreTransactionPath(dataDir)))
			rmSync(restoreTransactionPath(dataDir))

			const debris = `${dataDir}.restore-${newCheckpointOperationId()}`
			mkdirSync(debris)
			await rejects(
				Effect.runPromise(reconcileCheckpointRecovery(dataDir)),
				/without a valid transaction/,
			)
			ok(existsSync(debris))
		})
	})

	it("rejects symlinked transaction and restore topology without touching targets", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside-transaction")
			writeFileSync(outside, "{}")
			symlinkSync(outside, restoreTransactionPath(dataDir))
			await rejects(Effect.runPromise(reconcileCheckpointRecovery(dataDir)), /real file/)
			strictEqual(readFileSync(outside, "utf8"), "{}")
		})
		await withDataDir(async (dataDir) => {
			const operationId = newCheckpointOperationId()
			const checkpointId = newCheckpointId()
			const quarantineId = newCheckpointQuarantineId()
			const outside = join(dirname(dataDir), "outside-restore")
			mkdirSync(outside)
			writeFileSync(join(outside, "sentinel"), "preserve")
			writeRestoreTransaction(dataDir, operationId, checkpointId, quarantineId, "intent")
			symlinkSync(outside, restoreRootPath(dataDir, operationId))

			await rejects(Effect.runPromise(reconcileCheckpointRecovery(dataDir)), /real directory/)
			strictEqual(readFileSync(join(outside, "sentinel"), "utf8"), "preserve")
		})
	})
})

describe("checkpoint create failures", () => {
	it("names the stage that failed, since telemetry drops the message", async () => {
		await withDataDir(async (dataDir) => {
			const http = HttpClient.make((request) =>
				Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response("backup failed", { status: 500 })),
				),
			)
			const error = await Effect.runPromise(
				Effect.flip(
					createCheckpoint({ dataDir, host: "127.0.0.1", port: 1 }).pipe(
						Effect.provideService(HttpClient.HttpClient, http),
					),
				),
			)
			strictEqual(error._tag, "@maple/cli/CheckpointCreateError")
			ok(error._tag === "@maple/cli/CheckpointCreateError" && error.stage === "backup")
		})
	})

	it("refuses with an expected outcome and an Ok span while another live process holds the store", async () => {
		await withDataDir(async (dataDir) => {
			// The parent process is alive and is not us: a concurrent `maple checkpoint`.
			const lockPath = `${dataDir}.maple-maintenance-lock`
			mkdirSync(lockPath, { mode: 0o700 })
			writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.ppid }))
			// The refusal comes before any BACKUP request.
			const unreachable = HttpClient.make((request) =>
				Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response("unexpected", { status: 500 })),
				),
			)
			const spans: Array<Tracer.NativeSpan> = []
			const tracer = Tracer.make({
				span(options) {
					const span = new Tracer.NativeSpan(options)
					spans.push(span)
					return span
				},
			})
			const error = await Effect.runPromise(
				Effect.flip(
					createCheckpoint({ dataDir, host: "127.0.0.1", port: 1 }).pipe(
						Effect.provideService(HttpClient.HttpClient, unreachable),
						Effect.withTracer(tracer),
					),
				),
			)
			strictEqual(error._tag, "@maple/cli/CheckpointPreconditionError")
			match(error.message, /another Maple maintenance operation is active/)
			const create = Arr.findFirst(spans, (span) => span.name === "CheckpointService.create")
			ok(Option.isSome(create))
			const status = create.value.status
			ok(status._tag === "Ended" && Exit.isSuccess(status.exit))
			// The holder's lock is left alone.
			ok(existsSync(join(lockPath, "owner.json")))
		})
	})
})

describe("maintenance operations", () => {
	const spanExit = async (expected?: (error: string) => boolean) => {
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const exit = await Effect.runPromiseExit(
			maintenanceOperation({
				operation: "test",
				try: () => Promise.reject(new Error("no registered migration")),
				catch: () => "refused",
				...Option.match(Option.fromUndefinedOr(expected), {
					onNone: () => undefined,
					onSome: (expected) => ({ expected }),
				}),
			}).pipe(Effect.withTracer(tracer)),
		)
		const status = spans[0]?.status
		return { exit, spanOk: status?._tag === "Ended" && Exit.isSuccess(status.exit) }
	}

	it("closes the span Ok for a refusal the caller expects, and still fails", async () => {
		const { exit, spanOk } = await spanExit((error) => error === "refused")
		ok(Exit.isFailure(exit))
		strictEqual(spanOk, true)
	})

	it("closes the span Error for any other failure", async () => {
		const { exit, spanOk } = await spanExit()
		ok(Exit.isFailure(exit))
		strictEqual(spanOk, false)
	})
})

describe("backup configuration classification", () => {
	it("classifies only backup-specific errors", () => {
		const queryError = (detail: string) =>
			new LocalQueryError({
				status: 500,
				detail,
				message: `local query failed (500): ${detail}`,
				cause: detail,
			})
		ok(
			isMissingBackupConfigurationError(
				queryError("INVALID_CONFIG_PARAMETER: backups.allowed_disk is not set"),
			),
		)
		ok(isMissingBackupConfigurationError(queryError("Disk default is not allowed for backups")))
		ok(!isMissingBackupConfigurationError(queryError("INVALID_CONFIG_PARAMETER")))
		ok(!isMissingBackupConfigurationError(new Error("UNKNOWN_TABLE")))
		ok(!isMissingBackupConfigurationError(new Error("connection refused")))
	})
})

describe("durable filesystem primitives", () => {
	it("atomically replaces a file and syncs a directory on this platform", async () => {
		await withDataDir(async (dataDir) => {
			const path = join(dataDir, "state.json")
			await Effect.runPromise(durableWrite(path, "old\n"))
			await Effect.runPromise(durableWrite(path, "new\n"))
			strictEqual(readFileSync(path, "utf8"), "new\n")
			strictEqual(lstatSync(path).mode & 0o777, 0o600)
			await Effect.runPromise(syncDirectory(dataDir))
		})
	})

	it("leaves the old destination intact when injected before file sync or rename", async () => {
		await withDataDir(async (dataDir) => {
			const path = join(dataDir, "state.json")
			await Effect.runPromise(durableWrite(path, "old\n"))
			await rejects(
				Effect.runPromise(
					durableWrite(path, "new\n", {
						beforeFileSync: () => {
							throw new Error("sync fault")
						},
					}),
				),
				/sync fault/,
			)
			strictEqual(readFileSync(path, "utf8"), "old\n")
			await rejects(
				Effect.runPromise(
					durableWrite(path, "new\n", {
						beforeRename: () => {
							throw new Error("rename fault")
						},
					}),
				),
				/rename fault/,
			)
			strictEqual(readFileSync(path, "utf8"), "old\n")
			strictEqual(readFileSync(path, "utf8"), "old\n", "fault must not partially publish new bytes")
		})
	})

	it("does not treat descriptor/type errors as unsupported directory sync", () => {
		ok(isUnsupportedDirectorySyncError({ code: "EINVAL" }))
		ok(isUnsupportedDirectorySyncError({ code: "ENOTSUP" }))
		ok(!isUnsupportedDirectorySyncError({ code: "EBADF" }))
		ok(!isUnsupportedDirectorySyncError({ code: "EISDIR" }))
	})

	it("refuses symlinks while syncing a checkpoint tree", async () => {
		await withDataDir(async (dataDir) => {
			const outside = join(dirname(dataDir), "outside.txt")
			writeFileSync(outside, "outside")
			symlinkSync(outside, join(dataDir, "link"))
			await rejects(Effect.runPromise(syncTree(dataDir)), /non-file checkpoint entry/)
			await Effect.runPromise(syncTree(dataDir, { allowSymlinks: true }))
			ok(existsSync(outside))
		})
	})
})

const throwsMessage = (run: () => unknown, expected: RegExp): void => {
	try {
		run()
		throw new Error("expected function to throw")
	} catch (error) {
		match(error instanceof Error ? error.message : String(error), expected)
	}
}

describe("checkpoint backup request has no client-side timeout", () => {
	// The server executes BACKUP through a synchronous db.exec that cannot
	// observe client cancellation. A client timeout unwound checkpoint creation
	// and released the maintenance lock while the snapshot was still being
	// written — so a legitimately slow BACKUP must be waited out, not raced.
	//
	// Simulated time: every Clock.sleep runs 1000x faster, so the removed 30s
	// ceiling would fire at ~30ms real time while the stub server answers at
	// ~600ms — the old code deterministically failed here with its TimeoutError.
	const scaledClock: Clock.Clock = {
		currentTimeMillisUnsafe: () => DateTime.nowUnsafe().epochMilliseconds,
		currentTimeMillis: Effect.sync(() => DateTime.nowUnsafe().epochMilliseconds),
		currentTimeNanosUnsafe: () => BigInt(DateTime.nowUnsafe().epochMilliseconds) * 1_000_000n,
		currentTimeNanos: Effect.sync(() => BigInt(DateTime.nowUnsafe().epochMilliseconds) * 1_000_000n),
		monotonicTimeNanosUnsafe: () => process.hrtime.bigint(),
		monotonicTimeNanos: Effect.sync(() => process.hrtime.bigint()),
		sleep: (duration) =>
			Effect.promise(() => new Promise<void>((r) => setTimeout(r, Duration.toMillis(duration) / 1000))),
	}

	it("waits out a backup slower than the old 30s ceiling", async () => {
		const root = mkdtempSync(join(tmpdir(), "maple-backup-timeout-"))
		const dataDir = join(root, "data")
		mkdirSync(dataDir, { recursive: true })
		writeFileSync(`${dataDir}.maintenance-token`, "token\n")
		const slowClient = HttpClient.make((request) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(request, new Response('{"ok":true}', { status: 200 })),
			).pipe(Effect.delay("10 minutes")),
		)
		try {
			const exit = await Effect.runPromise(
				postCheckpointBackup("127.0.0.1", 4318, dataDir, newCheckpointId()).pipe(
					Effect.exit,
					Effect.provideService(HttpClient.HttpClient, slowClient),
					Effect.provideService(Clock.Clock, scaledClock),
				),
			)
			ok(Exit.isSuccess(exit), `slow backup must succeed, got ${JSON.stringify(exit)}`)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

/** One refresh the way `createCheckpoint` publishes it, minus the BACKUP. */
const simulateRefresh = async (dataDir: string): Promise<CheckpointId> => {
	const before = await readCheckpointState(dataDir)
	const operationId = newCheckpointOperationId()
	const checkpointId = newCheckpointId()
	writeSnapshot(dataDir, checkpointId, operationId)
	writeCheckpointOperation(dataDir, operationId, checkpointId, "manifest-complete", {
		revision: before.revision,
		current: before.current,
		previous: before.previous,
	})
	await reconcileCheckpointOperations(dataDir)
	await Effect.runPromise(sweepUnreferencedCheckpoints(dataDir, await readCheckpointState(dataDir)))
	return checkpointId
}

describe("checkpoints kept across a reset", () => {
	it("keeps every pre-reset checkpoint through two refreshes until explicitly released", async () => {
		await withDataDir(async (dataDir) => {
			const previous = newCheckpointId()
			const current = newCheckpointId()
			writeSnapshot(dataDir, previous)
			writeSnapshot(dataDir, current)
			writeState(dataDir, current, previous)
			mkdirSync(join(dataDir, "store"))

			const reset = await Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir))
			deepStrictEqual([...reset.preserved].sort(), [current, previous].sort())

			// The refresh loop starts right after the reset: at 30 and 60 minutes
			// both pre-reset checkpoints rotate out of current/previous.
			const first = await simulateRefresh(dataDir)
			const second = await simulateRefresh(dataDir)
			const state = await readCheckpointState(dataDir)
			strictEqual(state.current, second)
			strictEqual(state.previous, first)
			ok(existsSync(checkpointSnapshotDir(dataDir, current)))
			ok(existsSync(checkpointSnapshotDir(dataDir, previous)))
			strictEqual((await resolveCheckpoint(dataDir, current)).checkpointId, current)
			strictEqual((await listPreservedCheckpointPins(dataDir)).length, 2)

			const released = await Effect.runPromise(releasePreservedCheckpoints(dataDir))
			deepStrictEqual([...released.retired].sort(), [current, previous].sort())
			ok(!existsSync(checkpointSnapshotDir(dataDir, current)))
			ok(!existsSync(checkpointSnapshotDir(dataDir, previous)))
			ok(existsSync(checkpointSnapshotDir(dataDir, first)))
			ok(existsSync(checkpointSnapshotDir(dataDir, second)))
		})
	})

	it("resets a store whose registry is unreadable without pinning anything", async () => {
		await withDataDir(async (dataDir) => {
			mkdirSync(checkpointRoot(dataDir), { recursive: true })
			writeFileSync(checkpointStatePath(dataDir), "{bad json")
			mkdirSync(join(dataDir, "store"))

			const reset = await Effect.runPromise(resetLiveStorePreservingCheckpoints(dataDir))

			strictEqual(reset.preserved.length, 0)
			ok(!existsSync(join(dataDir, "store")))
		})
	})
})

describe("unreferenced checkpoint sweep", () => {
	it("retires a rotated-out checkpoint once its pin is gone, and never a malformed one", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			const previous = newCheckpointId()
			const pinned = newCheckpointId()
			const malformed = newCheckpointId()
			for (const id of [current, previous, pinned, malformed]) writeSnapshot(dataDir, id)
			writeFileSync(join(checkpointSnapshotDir(dataDir, malformed), "manifest.json"), "{bad json")
			writeState(dataDir, current, previous)
			const pinDir = join(checkpointRoot(dataDir), "pins", pinned)
			mkdirSync(pinDir, { recursive: true })
			writeFileSync(join(pinDir, "pin.json"), "{}")
			const state = await readCheckpointState(dataDir)

			deepStrictEqual(await Effect.runPromise(sweepUnreferencedCheckpoints(dataDir, state)), [])
			ok(existsSync(checkpointSnapshotDir(dataDir, pinned)))

			rmSync(pinDir, { recursive: true })
			deepStrictEqual(await Effect.runPromise(sweepUnreferencedCheckpoints(dataDir, state)), [pinned])
			ok(!existsSync(checkpointSnapshotDir(dataDir, pinned)))
			ok(existsSync(checkpointSnapshotDir(dataDir, malformed)))
			ok(existsSync(checkpointSnapshotDir(dataDir, current)))
			ok(existsSync(checkpointSnapshotDir(dataDir, previous)))
			deepStrictEqual(readdirSync(join(checkpointRoot(dataDir), "retiring")), [])
		})
	})

	it("removes sweep debris a crash left in the retirement root", async () => {
		await withDataDir(async (dataDir) => {
			const current = newCheckpointId()
			writeSnapshot(dataDir, current)
			writeState(dataDir, current)
			const debris = join(checkpointRoot(dataDir), "retiring", `sweep-${newCheckpointId()}-x`)
			mkdirSync(join(debris, "backup"), { recursive: true })
			const unrelated = join(checkpointRoot(dataDir), "retiring", "retirement-keep")
			mkdirSync(unrelated)

			await Effect.runPromise(sweepUnreferencedCheckpoints(dataDir, await readCheckpointState(dataDir)))

			ok(!existsSync(debris))
			ok(existsSync(unrelated))
		})
	})
})

describe("checkpoint refresh backoff", () => {
	it("doubles the wait per consecutive failure, caps it, and ignores an unreadable record", async () => {
		await withDataDir(async (dataDir) => {
			const interval = Duration.minutes(30)
			const healthy = await Effect.runPromise(checkpointRefreshBackoff(dataDir, interval))
			strictEqual(Duration.toMillis(healthy.delay), Duration.toMillis(interval))
			strictEqual(formatCheckpointRefreshBackoff(healthy), null)

			const failures = (consecutiveFailures: number) =>
				writeFileSync(
					checkpointFailuresPath(dataDir),
					JSON.stringify({
						formatVersion: 1,
						consecutiveFailures,
						lastFailureAt: "2026-01-01T00:00:00.000Z",
						lastError: "No space left on device\nstack",
					}),
				)
			failures(2)
			const backedOff = await Effect.runPromise(checkpointRefreshBackoff(dataDir, interval))
			strictEqual(Duration.toMillis(backedOff.delay), Duration.toMillis(Duration.hours(2)))
			match(
				formatCheckpointRefreshBackoff(backedOff) ?? "",
				/failed 2 time\(s\) in a row \(last: No space left on device\); next attempt in 2h\. Run `maple checkpoint`/,
			)

			failures(30)
			const capped = await Effect.runPromise(checkpointRefreshBackoff(dataDir, interval))
			strictEqual(Duration.toMillis(capped.delay), Duration.toMillis(Duration.hours(4)))

			writeFileSync(checkpointFailuresPath(dataDir), "{bad json")
			const unreadable = await Effect.runPromise(checkpointRefreshBackoff(dataDir, interval))
			strictEqual(unreadable.consecutiveFailures, 0)
		})
	})
})
