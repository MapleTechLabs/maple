// The real binary refusing a store command: what it says, and that a script sees it failed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LEGACY_LOCAL_SCHEMA } from "@maple/local-server/schema-identity"
import { storeMarkerPath, storeOpenMarkerPath } from "@maple/local-server/store-version"

let home = ""

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "maple-refusals-test-"))
})
afterAll(() => {
	rmSync(home, { recursive: true, force: true })
})

const maple = async (...args: ReadonlyArray<string>) => {
	const child = Bun.spawn(["bun", join(import.meta.dir, "../src/bin.ts"), ...args], {
		env: { PATH: process.env.PATH, HOME: home, MAPLE_TELEMETRY: "off", MAPLE_NO_UPDATE_CHECK: "1" },
		stdout: "ignore",
		stderr: "pipe",
	})
	const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
	return { stderr, exitCode }
}

describe("store commands that refuse", () => {
	test("a checkpoint with no server running says to start one", async () => {
		const { stderr, exitCode } = await maple(
			"checkpoint",
			"--data-dir",
			join(home, "data"),
			"--port",
			"1",
		)
		expect(exitCode).toBe(1)
		expect(stderr).toContain("maple is not running")
		expect(stderr).toContain("nothing answered at http://127.0.0.1:1")
		expect(stderr).not.toContain("local query failed")
	})

	test("archive verify with nothing archived fails instead of passing", async () => {
		const { stderr, exitCode } = await maple("archive", "verify", "--archive-dir", join(home, "typo"))
		expect(exitCode).toBe(1)
		expect(stderr).toContain("nothing to verify")
		expect(stderr).toContain("--archive-dir")
	})

	test("schema abandon without --yes exits 1", async () => {
		const { stderr, exitCode } = await maple("schema", "abandon", "--data-dir", join(home, "data"))
		expect(exitCode).toBe(1)
		expect(stderr).toContain("Target not abandoned.")
	})

	test("schema migrate with no store yet says start creates one, for that directory", async () => {
		const { stderr, exitCode } = await maple(
			"schema",
			"migrate",
			"--yes",
			"--data-dir",
			join(home, "empty"),
		)
		expect(exitCode).toBe(1)
		expect(stderr).toContain("nothing to migrate")
		expect(stderr).toContain("maple start --data-dir ~/empty")
		expect(stderr).not.toContain("fail closed")
	})

	test("an unclean store's recovery commands name that store, not the default one", async () => {
		const dataDir = join(home, "dirty")
		mkdirSync(join(dataDir, "store"), { recursive: true })
		writeFileSync(join(dataDir, "store", "part.bin"), "live")
		writeFileSync(
			storeMarkerPath(dataDir),
			JSON.stringify({
				chdb: LEGACY_LOCAL_SCHEMA.chdb,
				maple: "test",
				createdAt: "2026-01-01T00:00:00.000Z",
				schema: LEGACY_LOCAL_SCHEMA.fingerprint,
			}),
		)
		writeFileSync(storeOpenMarkerPath(dataDir), "999\n")

		const { stderr, exitCode } = await maple("schema", "migrate", "--yes", "--data-dir", dataDir)
		expect(exitCode).toBe(1)
		expect(stderr).toContain("maple restore --yes --data-dir ~/dirty")
		expect(stderr).toContain("maple start --reset --data-dir ~/dirty")
	})

	test("archive list refuses a signal it does not know", async () => {
		const { stderr, exitCode } = await maple("archive", "list", "--signal", "trace")
		expect(exitCode).toBe(1)
		expect(stderr).toContain("unknown signal 'trace'")
	})
})
