import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

// Lints planted files through the real plugin with the copy, number, grey and motion rules on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const RULES = [
	"couldnt-copy",
	"defect-not-loading",
	"instant-state",
	"max-animation-duration",
	"no-faint-text",
	"no-mono-numbers",
	"reduced-motion",
	"ui-copy",
]

const lint = (lines: ReadonlyArray<string>, filename = "src/pages/view.ts"): ReadonlyArray<string> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-text-motion-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: Object.fromEntries(RULES.map((rule) => [`maple/${rule}`, "error"])),
		}),
	)
	const file = join(dir, filename)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, `import type { Html } from "effect/ui/html"\n${lines.join("\n")}\n`)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", file], {
		encoding: "utf8",
		env: { ...process.env, MAPLE_UI_BASELINE: "off" },
	})
	rmSync(dir, { recursive: true, force: true })
	if (run.error || (run.status !== 0 && !run.stdout.includes("[Error/maple(")))
		throw new Error(run.stderr || run.stdout || String(run.error))
	return [...run.stdout.matchAll(/\[Error\/maple\(([a-z-]+)\)\]/g)].flatMap(([, rule]) => rule ?? [])
}

describe("ui-copy: em dash and organization", () => {
	test("an em dash in a sentence and the short word for organization are flagged", () => {
		expect(
			lint([
				`Hint(h).children("Clocks disagree — positions are corrected")`,
				`Hint(h).children("Only org admins can do this")`,
				`Hint(h).children("Switch orgs in the menu")`,
			]),
		).toEqual(["ui-copy", "ui-copy", "ui-copy"])
	})

	test("the empty value, a key, a path, a domain and code pass", () => {
		expect(
			lint([
				`Cell(h).children("—")`,
				`const key = "org"`,
				`const href = "/org/settings"`,
				`const ns = "http://www.w3.org/2000/svg"`,
				`const sql = "SELECT 1 WHERE org.id = 2"`,
				`Hint(h).children("Your organization")`,
			]),
		).toEqual([])
	})
})

describe("couldnt-copy", () => {
	test("each way of not saying Couldn't is flagged on a page", () => {
		expect(
			lint([
				`Line(h).children("Failed to save the monitor")`,
				`Line(h).children("Could not save the monitor")`,
				`Line(h).children("Unable to save the monitor")`,
				`Line(h).children("Trends failed to load")`,
			]),
		).toEqual(["couldnt-copy", "couldnt-copy", "couldnt-copy", "couldnt-copy"])
	})

	test("Couldn't passes, and so does an internal message outside pages and the kit", () => {
		expect(lint([`Line(h).children("Couldn't save the monitor")`])).toEqual([])
		expect(lint([`const message = "Could not decode the row"`], "src/platform/rows.ts")).toEqual([])
	})
})

describe("no-mono-numbers", () => {
	test("mono around a formatted number or a list's size is flagged", () => {
		expect(
			lint([
				`Typography(h, { mono: true }).children(formatNumber(total))`,
				`Badge(h, { mono: true }).children(String(rows.length))`,
				`h.span.class("font-mono text-xs").children(formatDuration(ms))`,
				`h.span.class("font-mono tabular-nums")`,
			]),
		).toEqual(["no-mono-numbers", "no-mono-numbers", "no-mono-numbers", "no-mono-numbers"])
	})

	test("mono machine text and a number in the interface font pass", () => {
		expect(
			lint([
				`Typography(h, { mono: true }).children(traceId)`,
				`Typography(h, { mono: true }).children(String(statusCode))`,
				`Typography(h, { numeric: true }).children(formatNumber(total))`,
			]),
		).toEqual([])
	})
})

describe("no-faint-text", () => {
	test("a word, a value or a formatted number in the faint grey is flagged", () => {
		expect(
			lint([
				`Typography(h, { tone: "faint" }).children("Last deploy")`,
				`Typography(h, { tone: "faint" }).children(row.name)`,
				`h.span.class("text-foreground-faint").children(formatNumber(total))`,
			]),
		).toEqual(["no-faint-text", "no-faint-text", "no-faint-text"])
	})

	test("a separator, an empty value and the subtle grey pass", () => {
		expect(
			lint([
				`Typography(h, { tone: "faint" }).children("·")`,
				`h.span.class("text-foreground-faint").children(EMPTY_VALUE)`,
				`Typography(h, { tone: "subtle" }).children("Last deploy")`,
			]),
		).toEqual([])
	})
})

describe("defect-not-loading", () => {
	test("a crashed read drawn as a skeleton or a loading value is flagged", () => {
		expect(
			lint([
				`match(result, { onDefect: () => ChartSkeleton(h) })`,
				`match(result, { onDefect: () => AsyncData.Loading() })`,
				`match(result, { onDefect: () => { return h.div.children(RowsSkeleton(h)) } })`,
			]),
		).toEqual(["defect-not-loading", "defect-not-loading", "defect-not-loading"])
	})

	test("a crashed read drawn as its failure passes", () => {
		expect(
			lint([
				`match(result, { onInitial: () => ChartSkeleton(h), onDefect: (defect) => ErrorState(h, { failure: toLoadFailure(defect) }) })`,
			]),
		).toEqual([])
	})
})

describe("motion", () => {
	test("an opacity transition beside a hover opacity is flagged", () => {
		expect(
			lint([
				`h.div.class("opacity-0 transition-opacity hover:opacity-100 active:opacity-100")`,
				`h.div.class("opacity-0 transition-[opacity,filter] group-hover:opacity-100")`,
			]),
		).toEqual(["instant-state", "instant-state"])
	})

	test("a fade no pointer drives, and a hover that moves, pass", () => {
		expect(
			lint([
				`h.div.class("transition-opacity data-closed:opacity-0")`,
				`h.div.class("opacity-0 transition-[opacity,scale] hover:opacity-100 active:opacity-100")`,
			]),
		).toEqual([])
	})

	test("an entrance or exit needs a reduced-motion variant", () => {
		expect(
			lint([
				`h.div.class("animate-in fade-in duration-150")`,
				`h.div.class("data-closed:animate-out fade-out")`,
			]),
		).toEqual(["reduced-motion", "reduced-motion"])
		expect(
			lint([
				`h.div.class("animate-in fade-in duration-150 motion-reduce:animate-none")`,
				`h.div.class("motion-safe:animate-in fade-in")`,
			]),
		).toEqual([])
	})

	test("a slow turn or a bare transition is over the limit, a width meter is not", () => {
		expect(
			lint([
				`h.span.class("transition-transform duration-500")`,
				`h.span.class("transition-[rotate] duration-500")`,
				`h.span.class("transition duration-500")`,
				`h.span.class("transition-[width] duration-500")`,
			]),
		).toEqual(["max-animation-duration", "max-animation-duration", "max-animation-duration"])
	})
})
