import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted files through the real plugin with only the two state-copy rules on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const lint = (source: string): ReadonlyArray<string> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-state-copy-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: { "maple/ui-copy": "error", "maple/failure-not-empty": "error" },
		}),
	)
	writeFileSync(join(dir, "view.ts"), source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", join(dir, "view.ts")], {
		encoding: "utf8",
		env: { ...process.env, MAPLE_UI_BASELINE: "off" },
	})
	rmSync(dir, { recursive: true, force: true })
	return run.stdout.split("\n").filter((line) => line.includes("maple("))
}

describe("ui-copy: Retry in a label", () => {
	test("a button labelled with Retry and a noun is flagged", () => {
		const reports = lint(`button(h, {}, ["Retry sync"])\n`)
		expect(reports).toHaveLength(1)
		expect(reports[0]).toContain("ui-copy")
	})

	test("a Retry label passed as an option is flagged", () => {
		expect(lint(`errorState(h, { retryLabel: "Retry the import" })\n`)).toHaveLength(1)
	})

	test("Try again, a Retrying status and an external field name pass", () => {
		const source = [
			`button(h, {}, ["Try again"])`,
			`typography(h, {}, ["Retrying automatically…"])`,
			`field("Retry policy", "Retry after exponential backoff delay", false)`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})

describe("failure-not-empty", () => {
	test("a Couldn't line drawn with emptyMessage is flagged", () => {
		const reports = lint(`emptyMessage(h, {}, ["Couldn't load issues"])\n`)
		expect(reports).toHaveLength(1)
		expect(reports[0]).toContain("failure-not-empty")
	})

	test("an empty message and an error state with the same words pass", () => {
		const source = [
			`emptyMessage(h, {}, ["No issues in this window"])`,
			`errorState(h, { failure, title: "Couldn't load issues", variant: "quiet" })`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})
