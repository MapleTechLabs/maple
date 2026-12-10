import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted files through the real plugin with only the convention rules on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const lint = (source: string): ReadonlyArray<string> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-convention-rules-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: {
				"maple/deployment-env-pair": "error",
				"maple/span-status-title-case": "error",
				"maple/no-weakened-oracle": "error",
				"maple/no-scene-cast": "error",
			},
		}),
	)
	writeFileSync(join(dir, "program.ts"), source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", join(dir, "program.ts")], {
		encoding: "utf8",
	})
	rmSync(dir, { recursive: true, force: true })
	return run.stdout.split("\n").filter((line) => line.includes("maple("))
}

const rulesOf = (reports: ReadonlyArray<string>) =>
	reports.map((line) => /maple\(([a-z-]+)\)/.exec(line)?.[1])

describe("deployment-env-pair", () => {
	test("a lone key in SQL text or a JS read is flagged", () => {
		const source = [
			"const a = `SELECT ResourceAttributes['deployment.environment'] AS env FROM traces`",
			`const b = "WHERE ResourceAttributes['deployment.environment.name'] = 'prod'"`,
			`const c = resource["deployment.environment"]`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual([
			"deployment-env-pair",
			"deployment-env-pair",
			"deployment-env-pair",
		])
	})

	test("both keys together, and dual-emit writes, pass", () => {
		const source = [
			`const a = "coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment'])"`,
			`const b = resource["deployment.environment.name"] || resource["deployment.environment"]`,
			`attributes["deployment.environment"] = env`,
			`attributes["deployment.environment.name"] = env`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})

describe("span-status-title-case", () => {
	test("upper-case status values are flagged", () => {
		const source = [`const a = "WHERE StatusCode = 'ERROR'"`, "const b = `StatusCode != 'OK'`"].join("\n")
		expect(rulesOf(lint(source))).toEqual(["span-status-title-case", "span-status-title-case"])
	})

	test("Title Case passes", () => {
		expect(lint(`const a = "WHERE StatusCode = 'Error' OR StatusCode = 'Ok'"`)).toEqual([])
	})
})

describe("no-weakened-oracle", () => {
	test("skip, fails, todo, only and skipIf are flagged", () => {
		const source = [
			`it.skip("a", () => {})`,
			`test.fails("b", () => {})`,
			`describe.only("c", () => {})`,
			`it.skipIf(true)("d", () => {})`,
			`it.todo("e")`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(Array(5).fill("no-weakened-oracle"))
	})

	test("plain tests and it.effect pass", () => {
		expect(lint(`it("a", () => {})\nit.effect("b", () => effect)\ndescribe("c", () => {})`)).toEqual([])
	})
})

describe("no-scene-cast", () => {
	test("as never, as any and as unknown as are flagged", () => {
		const source = [
			`const a = command as never`,
			`const b = command as any`,
			`const c = (run.command as unknown as { args: { text: string } }).args`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(["no-scene-cast", "no-scene-cast", "no-scene-cast"])
	})

	test("as const and a single narrowing pass", () => {
		expect(lint(`const a = ["x"] as const\nconst b = value as string`)).toEqual([])
	})
})
