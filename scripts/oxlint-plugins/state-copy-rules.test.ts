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
			rules: {
				"maple/empty-copy": "error",
				"maple/failure-not-empty": "error",
				"maple/ui-copy": "error",
			},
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
	test("a button or link labelled with Retry and a noun is flagged", () => {
		const reports = lint(
			[
				`button(h, {}, ["Retry sync"])`,
				`Button(h, {}, ["Retry sync"])`,
				`TextLink(h, { href: "/retry" }).children("Retry sync")`,
			].join("\n") + "\n",
		)
		expect(reports).toHaveLength(3)
		for (const report of reports) expect(report).toContain("ui-copy")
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
		const reports = lint(
			[
				`emptyMessage(h, {}, ["Couldn't load issues"])`,
				`EmptyMessage(h).children("Couldn't load issues")`,
			].join("\n") + "\n",
		)
		expect(reports).toHaveLength(2)
		for (const report of reports) expect(report).toContain("failure-not-empty")
	})

	test("a one-line builder empty message with a trailing period is flagged", () => {
		const reports = lint(
			[
				`EmptyMessage(h).children("No issues in this window.")`,
				`EmptyTitle(h).children("No alerts yet.")`,
			].join("\n") + "\n",
		)
		expect(reports).toHaveLength(2)
		for (const report of reports) expect(report).toContain("empty-copy")
	})

	test("an empty message and an error state with the same words pass", () => {
		const source = [
			`emptyMessage(h, {}, ["No issues in this window"])`,
			`errorState(h, { failure, title: "Couldn't load issues", variant: "quiet" })`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})
