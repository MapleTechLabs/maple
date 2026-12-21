// The real binary refusing a store command: what it says, and that a script sees it failed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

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

	test("schema abandon without --yes exits 1", async () => {
		const { stderr, exitCode } = await maple("schema", "abandon", "--data-dir", join(home, "data"))
		expect(exitCode).toBe(1)
		expect(stderr).toContain("Target not abandoned.")
	})

	test("archive list refuses a signal it does not know", async () => {
		const { stderr, exitCode } = await maple("archive", "list", "--signal", "trace")
		expect(exitCode).toBe(1)
		expect(stderr).toContain("unknown signal 'trace'")
	})
})
