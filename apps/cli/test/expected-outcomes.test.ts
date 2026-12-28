import { it } from "@effect/vitest"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Duration, Effect, Option, String as Str } from "effect"
import { ok, strictEqual } from "node:assert"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	checkpointFailedNote,
	childFailureReason,
	dirtyStoreRecoveryAdvice,
	needsInitialCheckpoint,
	parseCheckpointInterval,
} from "../src/commands/server"
import {
	CheckpointPreconditionError,
	chdbConfigPath,
	parseCheckpointId,
	resolveChdbConfigFile,
} from "@maple/local-server/checkpoints"
import { recoverExpected } from "../src/core/outcomes"

/** Run an effect, capturing anything written to stderr and restoring the real
 *  writer + exit code afterwards. */
const captureStderr = async (effect: Effect.Effect<void>): Promise<string> => {
	const original = process.stderr.write.bind(process.stderr)
	const previousExitCode = process.exitCode
	let captured = ""
	process.stderr.write = (chunk: string) => {
		captured += chunk
		return true
	}
	try {
		await Effect.runPromise(effect)
		return captured
	} finally {
		process.stderr.write = original
		// `?? 0`, not the raw value: assigning `undefined` back is a no-op in Bun, so
		// the 1 these helpers set would leak out and fail the whole test run.
		process.exitCode = previousExitCode ?? 0
	}
}

it("expected CLI outcomes", async () => {
	// The point of the recovery is that the root span stays Ok. That is only
	// observable through the *absence* of a failure, so the assertion is that the
	// effect succeeds while still reporting to the user.
	// succeeds instead of failing, so the root span closes Ok
	const output = await captureStderr(
		recoverExpected({
			_tag: "@maple/cli/ServerStateError",
			message: "maple is already running (PID 4242) — stop it with `maple stop`",
		}),
	)
	strictEqual(output, "error: maple is already running (PID 4242) — stop it with `maple stop`\n")

	// The "no `<backups>` stanza" refusal used to bill two error events: an Error
	// span on `CheckpointService.create` plus the `ServerError` the command
	// re-wrapped it into. It is now an expected outcome carrying the same text.
	// recovers the checkpoint precondition refusal with its message intact
	const refusal = new CheckpointPreconditionError({
		dataDir: "/home/u/.maple/data",
		message:
			"the running server's chDB config has no `<backups>` stanza, so it " +
			"cannot take checkpoints. Restart `maple start` without " +
			"`--chdb-config-file` to use the generated default, or add " +
			"`<backups><allowed_disk>default</allowed_disk>" +
			"<allowed_path>backups</allowed_path></backups>` to your config.",
	})

	strictEqual(refusal._tag, "@maple/cli/CheckpointPreconditionError")
	strictEqual(refusal.expected, true)
	strictEqual(await captureStderr(recoverExpected(refusal)), `error: ${refusal.message}\n`)

	// still exits non-zero, so scripts and CI keep their old behaviour
	const original = process.exitCode
	const restoreStderr = process.stderr.write.bind(process.stderr)
	process.stderr.write = () => true
	try {
		process.exitCode = 0
		await Effect.runPromise(
			recoverExpected({ _tag: "@maple/cli/ServerStateError", message: "not running" }),
		)
		strictEqual(process.exitCode, 1)
	} finally {
		process.stderr.write = restoreStderr
		process.exitCode = original ?? 0
	}
})

it("dirty-store recovery advice", () => {
	// The dead end this guards: `maple start` refused to open an unclean store and
	// told the user to run `maple restore --yes`, which aborted with "checkpoint
	// state not found" because no checkpoint had ever been taken. Both messages
	// were accurate and neither named a command that would get them running.
	{
		// never sends the user to restore when there is no checkpoint to restore
		const none = dirtyStoreRecoveryAdvice({ available: false, reason: "none" })
		ok(!Str.includes("maple restore")(none))
		ok(Str.includes("maple start --reset")(none))
		ok(Str.includes("maple checkpoint")(none))

		const unusable = dirtyStoreRecoveryAdvice({
			available: false,
			reason: "unusable",
			detail: "checkpoint backup size mismatch",
		})
		ok(!Str.includes("maple restore")(unusable))
		ok(Str.includes("checkpoint backup size mismatch")(unusable))
		ok(Str.includes("maple start --reset")(unusable))
	}
	{
		// sends a checkpoint another build took back to that build before offering a reset
		const advice = dirtyStoreRecoveryAdvice({
			available: false,
			reason: "other_build",
			checkpointId: parseCheckpointId("00000000-0000-4000-8000-000000000000"),
			restoreWith: "0.0.22",
			detail: "checkpoint schema mismatch (checkpoint: a; build: b)",
		})
		ok(Str.includes("maple update --tag v0.0.22")(advice))
		ok(Str.includes("maple restore --yes")(advice))
		const positionOf = (needle: string) => Option.getOrElse(Str.indexOf(needle)(advice), () => -1)
		ok(positionOf("maple update") < positionOf("maple start --reset"))
		ok(!Str.includes("unusable")(advice))
		ok(!Str.includes("cannot be recovered")(advice))
	}
	{
		// promises no version when no other release is known to restore the checkpoint
		const advice = dirtyStoreRecoveryAdvice({
			available: false,
			reason: "other_build",
			checkpointId: parseCheckpointId("00000000-0000-4000-8000-000000000000"),
			restoreWith: null,
			detail: "checkpoint schema mismatch (checkpoint: a; build: b)",
		})
		ok(!Str.includes("maple update")(advice))
		ok(!Str.includes("maple restore")(advice))
		ok(Str.includes("maple start --reset")(advice))
	}
	{
		// offers restore, naming the checkpoint, once one exists
		const advice = dirtyStoreRecoveryAdvice({
			available: true,
			checkpointId: parseCheckpointId("00000000-0000-4000-8000-000000000000"),
		})
		ok(Str.includes("maple restore --yes")(advice))
		ok(Str.includes("00000000-0000-4000-8000-000000000000")(advice))
		ok(Str.includes("maple start --reset")(advice))
	}
})

it("default chDB backups config", async () => {
	// places the generated config beside the data dir, not inside it
	strictEqual(chdbConfigPath("/home/u/.maple/data"), "/home/u/.maple/chdb-config.xml")

	{
		// generates a backups-enabled config when no --chdb-config-file is given
		const root = mkdtempSync(join(tmpdir(), "maple-chdb-config-"))
		try {
			const dataDir = join(root, "data")
			const resolved = await Effect.runPromise(
				resolveChdbConfigFile(dataDir, undefined).pipe(Effect.provide(BunServices.layer)),
			)

			strictEqual(resolved, chdbConfigPath(dataDir))
			ok(resolved !== undefined && existsSync(resolved))

			// Without these two, `BACKUP DATABASE default TO Disk('default', …)`
			// fails with Code 318 and checkpoints are impossible — which is exactly
			// the state this default exists to prevent.
			const xml = readFileSync(resolved, "utf8")
			ok(Str.includes("<allowed_disk>default</allowed_disk>")(xml))
			ok(Str.includes("<allowed_path>backups</allowed_path>")(xml))
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
	{
		// gives an in-memory store the ingest defaults without enabling backups
		const root = mkdtempSync(join(tmpdir(), "maple-chdb-config-"))
		try {
			const dataDir = join(root, "data")
			const resolved = await Effect.runPromise(
				resolveChdbConfigFile(dataDir, undefined, { backups: false }).pipe(
					Effect.provide(BunServices.layer),
				),
			)

			strictEqual(resolved, chdbConfigPath(dataDir))
			const xml = readFileSync(resolved ?? "", "utf8")
			ok(Str.includes("<cleanup_delay_period>1</cleanup_delay_period>")(xml))
			ok(!Str.includes("<backups>")(xml))
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
	{
		// honours a user-supplied config untouched and writes nothing
		const root = mkdtempSync(join(tmpdir(), "maple-chdb-config-"))
		try {
			const dataDir = join(root, "data")
			const supplied = join(root, "mine.xml")
			const resolved = await Effect.runPromise(
				resolveChdbConfigFile(dataDir, supplied).pipe(Effect.provide(BunServices.layer)),
			)

			strictEqual(resolved, supplied)
			strictEqual(existsSync(chdbConfigPath(dataDir)), false)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
})

it("a failed checkpoint only leans on a restore point the store has", () => {
	const refresh = (hasRestorePoint: boolean) =>
		checkpointFailedNote("refresh", hasRestorePoint, "maple checkpoint", "no space left on device")
	ok(Str.includes("the previous one still stands")(refresh(true)))
	ok(!Str.includes("still stands")(refresh(false)))
	ok(Str.includes("no restore point yet")(refresh(false)))
	ok(Str.includes("no space left on device")(refresh(true)))
	ok(Str.includes("no space left on device")(refresh(false)))
	strictEqual(
		childFailureReason("◌ copying\nerror: no space left on device\n  free some space\n"),
		"no space left on device",
	)
	strictEqual(childFailureReason("maple checkpoint exited 9"), "maple checkpoint exited 9")
})

it("initial checkpoint on start", () => {
	// The dead end this exists to close: nothing created a checkpoint except a
	// user typing `maple checkpoint`, so an unclean shutdown left `maple start`
	// with only one honest remedy — wipe the store. That was the CLI's largest
	// source of real errors, and every one was someone losing their telemetry.
	// takes one when a store with data has never been checkpointed
	strictEqual(needsInitialCheckpoint({ available: false, reason: "none" }, true), true)

	// Backing up an empty store yields a checkpoint that restores to nothing —
	// `maple start --reset` wearing a kinder word — at the cost of a BACKUP on
	// every first run. It would also have broken the crash-recovery probe, which
	// builds its fixture on a fresh store and asserts exactly one sealed
	// checkpoint.
	// does not back up a store that holds nothing yet
	strictEqual(needsInitialCheckpoint({ available: false, reason: "none" }, false), false)

	// never takes a second one
	strictEqual(
		needsInitialCheckpoint(
			{
				available: true,
				checkpointId: parseCheckpointId("00000000-0000-4000-8000-000000000000"),
			},
			true,
		),
		false,
	)

	// Overwriting a broken registry would destroy the evidence of why it broke,
	// and `maple restore` reports that state deliberately.
	// leaves an unusable registry alone rather than papering over it
	strictEqual(
		needsInitialCheckpoint(
			{ available: false, reason: "unusable", detail: "checkpoint backup size mismatch" },
			true,
		),
		false,
	)
})

it("--checkpoint-interval", () => {
	// accepts seconds, minutes and hours
	strictEqual(Duration.toSeconds(parseCheckpointInterval("45s") as Duration.Duration), 45)
	strictEqual(Duration.toSeconds(parseCheckpointInterval("30m") as Duration.Duration), 1800)
	strictEqual(Duration.toSeconds(parseCheckpointInterval("2h") as Duration.Duration), 7200)
	// The flag text is what a user types, so tolerate the spacing and case.
	strictEqual(Duration.toSeconds(parseCheckpointInterval(" 15 M ") as Duration.Duration), 900)

	// treats off, none and zero as disabled
	for (const value of ["off", "none", "0", "OFF"]) {
		strictEqual(parseCheckpointInterval(value), undefined, value)
	}

	// A typo that fell back to the default would be merely surprising; one that
	// fell back to *off* would silently reintroduce the data loss the refresh
	// loop exists to prevent. Neither is acceptable, so it is rejected.
	// rejects anything it cannot parse rather than guessing
	for (const value of ["30", "later", "5d", "-10m", "m", "30 minutes", ""]) {
		strictEqual(parseCheckpointInterval(value), "invalid", value)
	}
})
