import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted Effect UI views through the real plugin with the systomic-adapted rules on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const RULES = [
	"dropdown-scroll-padding",
	"focus-visible",
	"hit-slop",
	"input-font-size",
	"max-animation-duration",
	"max-blur",
	"origin-aware-scale",
	"prefer-dvh",
]

const EFFECT_UI = `import type { Html } from "effect/ui/html"\n`

type Report = { readonly rule: string; readonly message: string }

const lint = (source: string, filename = "view.ts"): ReadonlyArray<Report> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-systomic-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: Object.fromEntries(RULES.map((rule) => [`maple/${rule}`, "error"])),
		}),
	)
	const target = join(dir, filename)
	writeFileSync(target, source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", target], {
		encoding: "utf8",
		env: { ...process.env, MAPLE_UI_BASELINE: "off" },
	})
	rmSync(dir, { recursive: true, force: true })
	return run.stdout.split("\n").flatMap((line) => {
		const match = /^[^:]+:\d+:\d+: (.*) \[Error\/maple\(([a-z-]+)\)\]$/.exec(line)
		const message = match?.[1]
		const rule = match?.[2]
		return message === undefined || rule === undefined ? [] : [{ rule, message }]
	})
}

const effect = (source: string, filename?: string) => lint(`${EFFECT_UI}${source}\n`, filename)
const rules = (reports: ReadonlyArray<Report>) => reports.map((report) => report.rule)

describe("focus-visible", () => {
	test("flags focus: variants and suggests focus-visible:", () => {
		const reports = effect(`h.a.class("sr-only focus:not-sr-only data-open:focus:bg-accent")`)
		expect(rules(reports)).toEqual(["focus-visible", "focus-visible"])
		expect(reports[0]?.message).toContain("focus-visible:not-sr-only")
		expect(reports[1]?.message).toContain("data-open:focus-visible:bg-accent")
	})

	test("allows focus-visible: and focus-within:", () => {
		expect(effect(`h.button.class("focus-visible:ring-2 focus-within:border-ring")`)).toEqual([])
	})
})

describe("prefer-dvh", () => {
	test("flags h-screen, min-h-screen, and 100vh arbitrary heights", () => {
		const reports = effect(
			`h.div.class("min-h-screen")\nh.div.class("h-[calc(100vh-9rem)]")\nconst s = { "--available-height": "100vh" }`,
		)
		expect(rules(reports)).toEqual(["prefer-dvh", "prefer-dvh", "prefer-dvh"])
	})

	test("allows dvh units", () => {
		expect(effect(`h.div.class("min-h-dvh h-[calc(100dvh-9rem)]")`)).toEqual([])
	})
})

describe("max-blur", () => {
	test("flags blur over 20px", () => {
		const reports = effect(`h.div.class("blur-[100px] backdrop-blur-xl backdrop-blur-2xl")`)
		expect(rules(reports)).toEqual(["max-blur", "max-blur", "max-blur"])
	})

	test("allows blur at or under 20px", () => {
		expect(effect(`h.div.class("blur-sm backdrop-blur-lg blur-[20px]")`)).toEqual([])
	})
})

describe("dropdown-scroll-padding", () => {
	test("flags scrolling popup lists with padding but no scroll-py-*", () => {
		const reports = effect(
			`const s = "bg-popover overflow-y-auto p-1"\nconst o = { listClassName: "max-h-72 overflow-y-auto p-1" }`,
		)
		expect(rules(reports)).toEqual(["dropdown-scroll-padding", "dropdown-scroll-padding"])
	})

	test("resolves local string constants in template literals", () => {
		const reports = effect(
			`const SURFACE = "bg-popover p-1"\nexport const content = \`\${SURFACE} overflow-y-auto\``,
			"dropdown-menu.styles.ts",
		)
		expect(rules(reports)).toEqual(["dropdown-scroll-padding"])
	})

	test("allows scrolling popup lists with matching scroll-py-*", () => {
		expect(effect(`const s = "bg-popover overflow-y-auto p-1 scroll-py-1"`)).toEqual([])
	})
})

describe("origin-aware-scale", () => {
	test("flags anchored popups scaling in without an origin-* utility", () => {
		const reports = effect(
			`const POPUP = "rounded-lg bg-popover p-3 transition-[opacity,scale] starting:scale-98 starting:opacity-0"`,
		)
		expect(rules(reports)).toEqual(["origin-aware-scale"])
		expect(
			rules(
				effect(
					`const POPUP = "rounded-lg bg-popover animate-enter [--enter-scale:0.97] motion-reduce:animate-none"`,
				),
			),
		).toEqual(["origin-aware-scale"])
	})

	test("allows popups that set origin-*", () => {
		expect(
			effect(
				`const POPUP = "origin-(--transform-origin) rounded-lg bg-popover p-3 transition-[opacity,scale] starting:scale-98 starting:opacity-0"`,
			),
		).toEqual([])
	})
})

describe("max-animation-duration", () => {
	test("flags UI transitions slower than 300ms", () => {
		const reports = effect(
			`h.div.class("animate-enter duration-500")\nh.button.class("transition-[opacity,scale] data-[active=false]:duration-400")`,
		)
		expect(rules(reports)).toEqual(["max-animation-duration", "max-animation-duration"])
	})

	test("allows UI transitions at or under 300ms and non-UI width meters", () => {
		expect(
			effect(
				`h.div.class("animate-enter duration-200")\nh.div.class("transition-[width] duration-500")`,
			),
		).toEqual([])
	})
})

describe("hit-slop", () => {
	test("flags sub-24px interactive targets without pseudo-element hit slop", () => {
		const reports = effect(
			`const x = "size-5 cursor-pointer rounded-xs"\nPressable(h, { className: "size-4" })`,
		)
		expect(rules(reports)).toEqual(["hit-slop", "hit-slop"])
	})

	test("allows sub-24px controls with expanded pseudo-element hit area", () => {
		expect(
			effect(
				`const x = "relative size-5 cursor-pointer after:absolute after:-inset-1"\nPressable(h, { className: "relative size-4 after:absolute after:-inset-1.5" })`,
			),
		).toEqual([])
	})
})

describe("input-font-size", () => {
	test("flags inputs with mobile font size below 16px", () => {
		const reports = effect(
			`h.input.class("font-mono text-sm")\nInput(h, { id: "q", className: "text-xs" })\nTextarea(h, { id: "c", className: "text-base", controlClassName: "font-mono text-xs" })\nWhereFieldNoDeps(h, { props: { textareaClassName: "min-h-8 text-xs" } })\nconst TEXTAREA_CLASS = "min-h-8 text-xs"\nconst SEARCH_INPUT = "text-2xs"`,
		)
		expect(rules(reports)).toEqual([
			"input-font-size",
			"input-font-size",
			"input-font-size",
			"input-font-size",
			"input-font-size",
			"input-font-size",
		])
	})

	test("allows inputs that keep text-base on mobile and shrink at sm:", () => {
		expect(
			effect(
				`h.input.class("font-mono text-base sm:text-sm")\nInput(h, { id: "q", className: "text-base sm:text-xs", controlClassName: "font-mono text-base sm:text-xs" })\nWhereFieldNoDeps(h, { props: { textareaClassName: "min-h-8 text-base sm:text-xs" } })`,
			),
		).toEqual([])
	})
})
