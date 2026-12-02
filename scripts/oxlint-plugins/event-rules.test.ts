import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted files through the real plugin with only `no-late-event-cancel` on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

/** The 1-based lines `no-late-event-cancel` reports in `lines`. */
const reportedLines = (lines: ReadonlyArray<string>): ReadonlyArray<number> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-event-rules-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: { "maple/no-late-event-cancel": "error" },
		}),
	)
	writeFileSync(join(dir, "program.ts"), lines.join("\n"))
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", join(dir, "program.ts")], {
		encoding: "utf8",
	})
	rmSync(dir, { recursive: true, force: true })
	return run.stdout
		.split("\n")
		.filter((line) => line.includes("maple(no-late-event-cancel)"))
		.map((line) => Number(line.split(":")[1]))
		.sort((a, b) => a - b)
}

describe("no-late-event-cancel", () => {
	test("a cancel or defaultPrevented read in a Stream stage is flagged, through Effect.sync too", () => {
		expect(
			reportedLines([
				`const a = Stream.map(clicks, (event) => { event.preventDefault(); return 1 })`,
				`const b = clicks.pipe(Stream.tap((event) => Effect.sync(() => event.stopPropagation())))`,
				`const c = Stream.filter(keys, (event) => !event.defaultPrevented)`,
				`const d = Stream.flatMap(unloads, (event) => { event.returnValue = ""; return Stream.empty })`,
			]),
		).toEqual([1, 2, 3, 4])
	})

	test("a named function of the file that cancels is flagged where a stage calls or takes it", () => {
		expect(
			reportedLines([
				`const hrefOf = (event) => { event.preventDefault(); return Option.some("/") }`,
				`function shortcutOf(event) { if (event.defaultPrevented) return null; return 1 }`,
				`const plain = (event) => event.key`,
				`const a = Stream.flatMap(clicks, (event) => Stream.fromIterable(Option.toArray(hrefOf(event))))`,
				`const b = Stream.filterMap(keys, shortcutOf)`,
				`const c = Stream.map(keys, plain)`,
				`const d = eventsFilterMap({ target, type: "click", filterMapEvent: hrefOf })`,
			]),
		).toEqual([4, 5])
	})

	test("a decision inside the dispatch is not flagged", () => {
		expect(
			reportedLines([
				`const a = eventsFilterMap({ target, type: "keydown", filterMapEvent: (event) => { event.preventDefault(); return Option.none() } })`,
				`const b = Stream.callback((queue) => Effect.sync(() => target.addEventListener("click", (event) => event.preventDefault())))`,
				`const c = Stream.flatMap(els, (el) => Stream.fromEffect(Effect.sync(() => el.addEventListener("click", (event) => event.preventDefault()))))`,
				`const d = Stream.map(els, (el) => ({ onClick: (event) => event.preventDefault() }))`,
				`const e = Stream.map(keys, (event) => event.key)`,
			]),
		).toEqual([])
	})
})
