import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

// Lints planted Effect UI views through the real plugin.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const RULES = [
	"style-states",
	"no-dynamic-utility",
	"no-raw-control",
	"no-raw-heading",
	"no-raw-link",
	"no-clickable-div",
	"prefer-typography",
	"prefer-stack",
	"no-kit-styles-in-pages",
	"kit-class-layout-only",
	"no-handrolled-kit-look",
	"no-raw-color",
	"no-arbitrary-text-size",
	"no-arbitrary-spacing",
	"no-faded-text",
]

const EFFECT_UI = `import type { Html } from "effect/ui/html"\n`

type Report = { readonly rule: string; readonly message: string }

const lint = (
	source: string,
	fixtures: Readonly<Record<string, string>> = {},
	filename = "view.ts",
): ReadonlyArray<Report> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-ui-kit-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: Object.fromEntries(RULES.map((rule) => [`maple/${rule}`, "error"])),
		}),
	)
	for (const [file, text] of Object.entries(fixtures)) writeFileSync(join(dir, file), text)
	const file = join(dir, filename)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", file], {
		encoding: "utf8",
		env: { ...process.env, MAPLE_UI_BASELINE: "off" },
	})
	rmSync(dir, { recursive: true, force: true })
	if (run.error || (run.status !== 0 && !run.stdout.includes("[Error/maple(")))
		throw new Error(run.stderr || run.stdout || String(run.error))
	return run.stdout.split("\n").flatMap((line) => {
		const match = /^(?:[A-Za-z]:)?[^:]+:\d+:\d+: (.*) \[Error\/maple\(([a-z-]+)\)\]$/.exec(line)
		const message = match?.[1]
		const rule = match?.[2]
		return message === undefined || rule === undefined ? [] : [{ rule, message }]
	})
}

const effect = (source: string) => lint(`${EFFECT_UI}${source}\n`)
const plain = (source: string) => lint(`${source}\n`)
const rules = (reports: ReadonlyArray<Report>) => reports.map((report) => report.rule)

describe("no-raw-control", () => {
	test("a called button in a file without an effect/ui import still names the kit", () => {
		const reports = plain(`h.button("Save")`)
		expect(rules(reports)).toEqual(["no-raw-control"])
		expect(reports[0]?.message).toContain("`Button` / `LinkButton` (kit/Button)")
	})

	test("a bare `h.input` member outside an Effect UI file is not read as an element", () => {
		expect(plain(`const field = h.input`)).toEqual([])
	})

	test("an Effect UI button chain is one report naming `Button`", () => {
		const reports = effect(`h.button.attrs({ type: "button" }).on("click", m).children("Save")`)
		expect(rules(reports)).toEqual(["no-raw-control"])
		expect(reports[0]?.message).toContain("`Button` / `LinkButton` (kit/Button)")
	})

	test("a bare Effect UI `h.input` child is flagged", () => {
		const reports = effect(`h.div.children(h.input)`)
		expect(rules(reports)).toEqual(["no-raw-control"])
		expect(reports[0]?.message).toContain("`Input` (kit/Input)")
	})

	test("an Effect UI code chip names `InlineCode`", () => {
		const reports = effect(`h.code.class("rounded-sm bg-muted px-1").children(key)`)
		expect(reports[0]?.message).toContain("`InlineCode` (kit/InlineCode)")
	})

	test("a plain Effect UI code and the kit's Button pass", () => {
		expect(effect(`h.code.children(key)\nButton(h, {}, ["Save"]).on("click", m)`)).toEqual([])
	})
})

describe("no-raw-heading", () => {
	test("a heading names the kit headings", () => {
		const reports = effect(`h.h2("Title")`)
		expect(rules(reports)).toEqual(["no-raw-heading"])
		expect(reports[0]?.message).toContain("`SectionHeading` (src/kit/SectionHeading)")
	})
})

describe("no-raw-link", () => {
	test("an underlined Effect UI link via attrs is flagged", () => {
		const reports = effect(`h.a.attrs({ href, class: "underline" }).children("Docs")`)
		expect(rules(reports)).toEqual(["no-raw-link"])
		expect(reports[0]?.message).toContain("`LinkButton`")
	})

	test('a link look set with attr("class") is flagged', () => {
		expect(rules(effect(`h.a.attr("class", "hover:text-foreground").children("Docs")`))).toEqual([
			"no-raw-link",
		])
	})

	test("an unstyled Effect UI link passes", () => {
		expect(effect(`h.a.attrs({ href }).children("Docs")`)).toEqual([])
	})
})

describe("no-clickable-div", () => {
	test("an Effect UI span with on(click) is flagged", () => {
		const reports = effect(`h.span.class("cursor-pointer").on("click", m).children("x")`)
		expect(rules(reports)).toEqual(["no-clickable-div"])
		expect(reports[0]?.message).toContain('`h.span` with `.on("click", …)`')
	})

	test("an Effect UI li listening to another event passes", () => {
		expect(effect(`h.li.on("pointerenter", m).children("x")`)).toEqual([])
	})
})

describe("prefer-typography", () => {
	test("an Effect UI text run names `Typography`", () => {
		const reports = effect(`h.p.class("text-xs leading-relaxed text-muted-foreground").children(note)`)
		expect(rules(reports)).toEqual(["prefer-typography"])
		expect(reports[0]?.message).toContain('`h.p.class("text-xs leading-relaxed text-muted-foreground")`')
		expect(reports[0]?.message).toContain("`Typography(h, {")
	})

	test("a text run with spacing, or a computed class, passes", () => {
		expect(effect(`h.p.class("mt-2 text-xs").children(note)\nh.span.class(typographyClass(o))`)).toEqual(
			[],
		)
	})
})

describe("prefer-stack", () => {
	test("an Effect UI flex column names `VStack`", () => {
		const reports = effect(`h.div.class("flex flex-col gap-2").children(a, b)`)
		expect(rules(reports)).toEqual(["prefer-stack"])
		expect(reports[0]?.message).toContain("`VStack(h, {")
	})

	test("class tokens across .class arguments count together", () => {
		const reports = effect(`h.section.class("flex", "gap-2").children(a)`)
		expect(reports[0]?.message).toContain("`HStack(h, {")
	})

	test("a toggled display passes", () => {
		expect(effect(`h.div.class("hidden md:flex").children(a)`)).toEqual([])
	})
})

describe("no-kit-styles-in-pages", () => {
	test("importing a style table is flagged in an Effect UI page", () => {
		expect(rules(effect(`import { buttonVariants } from "@maple/views/kit/button.styles"`))).toEqual([
			"no-kit-styles-in-pages",
		])
	})
})

describe("kit-class-layout-only", () => {
	test("an Effect UI kit restyled through className is flagged", () => {
		const reports = effect(
			`import { Badge } from "@maple/views/kit/Display"\nBadge(h, { className: "text-xs" }).children("x")`,
		)
		expect(rules(reports)).toEqual(["kit-class-layout-only"])
		expect(reports[0]?.message).toContain("the kit's `Badge`")
	})

	test("a class chained onto a kit builder is flagged", () => {
		const reports = effect(
			`import { Panel } from "@maple/views/kit/Panel"\nPanel(h).class("rounded-xl").children(a)`,
		)
		expect(rules(reports)).toEqual(["kit-class-layout-only"])
	})

	test("layout classes on a kit component pass", () => {
		const source = `import { Button } from "@maple/views/kit/Button"\nButton(h, { className: "w-full" }, ["Go"]).class("mt-2")`
		expect(effect(source)).toEqual([])
	})
})

describe("no-handrolled-kit-look", () => {
	test("an Effect UI span drawn as a badge names `Badge`", () => {
		const reports = effect(`h.span.class("rounded px-1.5 text-2xs bg-muted").children("x")`)
		expect(rules(reports)).toContain("no-handrolled-kit-look")
		expect(reports.find((report) => report.rule === "no-handrolled-kit-look")?.message).toContain(
			"`Badge` (kit/Display)",
		)
	})

	test("an Effect UI stack drawn as a divided list is flagged", () => {
		const reports = effect(`VStack(h, { className: "divide-y border rounded-md" }).children(a)`)
		expect(rules(reports)).toEqual(["no-handrolled-kit-look"])
	})
})

describe("class value rules on Effect UI class strings", () => {
	test("a palette colour in .class is flagged", () => {
		expect(rules(effect(`h.div.class("bg-red-500").children(a)`))).toEqual(["no-raw-color"])
	})

	test("an arbitrary text size in attrs({ class }) is flagged", () => {
		expect(rules(effect(`h.div.attrs({ class: "text-[13px]" }).children(a)`))).toEqual([
			"no-arbitrary-text-size",
		])
	})

	test('an arbitrary space in attr("class") is flagged', () => {
		expect(rules(effect(`h.div.attr("class", "px-[12px]").children(a)`))).toEqual([
			"no-arbitrary-spacing",
		])
	})

	test("faded text in .class is flagged", () => {
		expect(rules(effect(`h.div.class("text-muted-foreground/60").children(a)`))).toEqual([
			"no-faded-text",
		])
	})
})

describe("class expressions", () => {
	test("follows local const aliases, concatenation and static template interpolation", () => {
		const reports = effect(
			[
				'const base = "flex" as const',
				'const row = base + " gap-2"',
				'const link = "underline"',
				"h.div.class(row)",
				"h.a.attrs({ class: `${link} block` })",
				'h.span.attr("class", label)',
				'const label = "text-xs"',
			].join("\n"),
		)
		expect(rules(reports).sort()).toEqual(["no-raw-link", "prefer-stack", "prefer-typography"])
	})

	test("uses the nearest binding and leaves unknown or cyclic layouts alone", () => {
		expect(
			effect(
				[
					'const row = "flex"',
					"function render(row) { return h.div.class(row) }",
					'{ const row = "hidden md:flex"; h.div.class(row) }',
					'let mutable = "flex"; mutable = layout; h.div.class(mutable)',
					"const a = b; const b = a; h.div.class(a)",
					"h.div.class(row + dynamic)",
				].join("\n"),
			),
		).toEqual([])
	})

	test("checks known styles within conditional kit classes and link classes", () => {
		const reports = effect(
			[
				'import { Button } from "@maple/views/kit/Button"',
				'const fill = "bg-card"',
				'const link = "hover:underline active:underline"',
				'const tint = enabled ? fill : layout; Button(h, { className: cn(tint, layout) }, ["Go"])',
				"h.a.class(cn(link, layout))",
			].join("\n"),
		)
		expect(rules(reports).sort()).toEqual(["kit-class-layout-only", "no-raw-link"])
	})
})

describe("styles across modules and runtime choices", () => {
	test("follows aliases, re-exports, namespace and default imports without executing modules", () => {
		const reports = lint(
			`${EFFECT_UI}
			import label, { row as layout } from "./barrel"
			import * as styles from "./styles.js"
			h.div.class(layout)
			h.span.class(label)
			h.a.attrs({ class: styles.link })
			function scoped(layout) { return h.div.class(layout) }`,
			{
				"styles.ts": `throw new Error("never execute")
					const base = "flex"
					export const row = base + " gap-2"
					export default "text-xs"
					export const link = "underline"`,
				"barrel.ts": 'export { default } from "./styles"; export * from "./styles"',
			},
		)
		expect(rules(reports).sort()).toEqual(["no-raw-link", "prefer-stack", "prefer-typography"])
	})

	test("checks computed keys and simple helpers at the use site, including kit options", () => {
		const reports = lint(
			`${EFFECT_UI}
			import { Button } from "@maple/views/kit/Button"
			import { row, styles, options, link } from "./theme"
			h.div.class(row("gap-2"))
			h.span.class(styles[severity])
			h.a.class(link(false))
			h.a.class(link(enabled))
			Button(h, options, ["Save"])
			Button(h, { className: styles[severity] }, ["Save"])`,
			{
				"theme.ts": `export const styles = { warn: "text-severity-warn", error: "text-severity-error" } as const
				export const row = (gap: string) => cn("flex", gap)
				export const options = { className: "bg-muted" }
				export function link(on: boolean) { return on ? "underline" : "block" }`,
			},
		)
		expect(rules(reports).sort()).toEqual([
			"kit-class-layout-only",
			"kit-class-layout-only",
			"kit-class-layout-only",
			"no-raw-link",
			"prefer-stack",
			"prefer-typography",
		])
	})

	test("evaluates conditional strings, lists, and class dictionaries", () => {
		const reports = effect(
			[
				'const labels = ["text-sm", "text-xs"] as const',
				"h.span.class(labels[index])",
				'h.div.class(cn(["flex", open && "gap-1"], { "items-center": aligned }))',
				'h.a.class(["block", hasLink ? "underline" : ""].join(" "))',
				'h.p.class(`text-xs ${active ? "font-medium" : "font-normal"}`)',
			].join("\n"),
		)
		expect(rules(reports).sort()).toEqual([
			"no-raw-link",
			"prefer-stack",
			"prefer-typography",
			"prefer-typography",
		])
	})

	test("does not invent layouts from separate branches, cycles, or missing modules", () => {
		expect(
			lint(
				`${EFFECT_UI}
			import { cycle } from "./a"
			import { missing } from "./absent"
			h.div.class(cycle)
			h.div.class(missing)
			h.div.class(isRow ? "flex" : "grid")
			h.div.class(isRow ? "flex" : "flex flex-col")
			h.div.class(flag ? "h-px" : "bg-border")
			h.span.class(flag ? "rounded-full size-2" : "bg-muted")
			h.a.class(cn({ underline: false }))
			h.div.class(stylesFromApi())`,
				{
					"a.ts": 'export { cycle } from "./b"',
					"b.ts": 'export { cycle } from "./a"',
				},
			),
		).toEqual([])
	})

	test("follows imported attribute objects, spreads, and namespaced helpers", () => {
		const reports = lint(
			`${EFFECT_UI}
 import * as theme from "./theme"
 import { Button } from "@maple/views/kit/Button"
 h.a.attrs(theme.attrs)
 h.a.attrs({...theme.attrs, class: "block"})
 h.section.class(cn("flex", options.className))
 h.div.class(theme.layout("gap-1"))
 Button(h, { ...theme.options }, ["save"])
 Button(h, { ...theme.options, className: "w-full" }, ["save"])`,
			{
				"theme.ts": `export const attrs = {class:"underline"}
 export const options = {className:"text-primary"}
 export const layout = (gap: string) => cn("flex", gap)`,
			},
		)
		expect(rules(reports).sort()).toEqual([
			"kit-class-layout-only",
			"no-raw-link",
			"prefer-stack",
			"prefer-stack",
		])
	})

	test("respects shadowed joiners and preserves class chains with unrelated attributes", () => {
		expect(
			rules(
				effect(`
 import {cn as merge} from "@maple/ui/lib/utils"
 h.span.class(merge("text-xs", enabled && "font-medium")).attrs({ title })
 function render(cn) { return h.div.class(cn("flex")) }
 `),
			),
		).toEqual(["prefer-typography"])
	})

	test("requires complete utility names, including unknown runtime suffixes", () => {
		expect(
			rules(
				effect(
					[
						"const fill = `hover:bg-${tone}`",
						"h.div.class(fill)",
						'h.div.attr("class", "gap-" + size)',
						'Button(h, { className: `rounded-${small ? "sm" : "lg"}` })',
						"h.div.class(`block ${props.className}`)",
						"h.div.class(`react-flow__node-${node.type}`)",
					].join("\n"),
				),
			),
		).toEqual(Array(3).fill("no-dynamic-utility"))
	})
})

describe("style-states", () => {
	test("Windows paths distinguish kit internals from page overrides and still check DOM styles", () => {
		const source = `
 import { Badge } from "@maple/views/kit/Display"
 Badge(h, {style: {fontWeight: "900"}})
 node.style.letterSpacing = "5px"`
		const kit = lint(source, {}, "packages\\views\\src\\kit\\Example.ts")
		expect(rules(kit)).toEqual(["style-states"])
		expect(kit[0]?.message).toContain("tracking-tokens")
		const page = lint(source, {}, "apps\\web\\src\\pages\\Example.ts")
		expect(rules(page)).toEqual(["style-states", "style-states"])
	})
	test("finds unused branches in imported state tables, early returns and switch arms", () => {
		const reports = lint(
			`${EFFECT_UI}
 import {card, look} from "./states"
 h.div.attrs({style: styleText(card[state])})
 h.div.class(cn("transition-shadow", look(state)))
 h.span.attr("style", styleText({width: measured(), fontWeight: failed ? 700 : 500}))`,
			{
				"states.ts": `
 export const card = {normal: {borderRadius: "var(--radius-sm)"}, failed: {borderRadius: "12px"}}
 export function look(state) {
   if (state === "loading") return "block"
   switch (state) {
     case "failed": return "hover:bg-muted active:bg-muted"
     default: return "shrink-0"
   }
 }`,
			},
		)
		expect(rules(reports)).toEqual(Array(3).fill("style-states"))
		for (const rule of ["font-weight-scale", "instant-state", "no-arbitrary-radius"]) {
			expect(reports.some((report) => report.message.includes(`maple/${rule}`))).toBe(true)
		}
	})
	test("finds kit overrides in a Map, including a fallback for a missing key", () => {
		const reports = effect(`
 import { Badge } from "@maple/views/kit/Display"
 const badges = new Map([["db", {tone:"text-chart-3"}], ["http", {tone:"shrink-0"}]])
 const entry = badges.get(kind) ?? {tone:"w-4"}
 Badge(h, { className: entry.tone })
 Badge(h, { className: badges.get("http").tone })`)
		expect(rules(reports)).toEqual(["kit-class-layout-only"])
	})
	test("inspects finite maps and styles serialized behind a callback", () => {
		const reports = effect(`
 const table = new Map([["ok", {fontWeight: "400"}], ["error", {fontWeight: "900"}]])
 const render = (state) => opaque(styleText(table.get(state)))
 h.span.attr("style", styleText(table.get("ok")))`)
		expect(rules(reports)).toEqual(["style-states"])
		expect(reports[0]?.message).toContain("maple/font-weight-scale")
	})
	test("checks interaction and motion across arguments, chains and unknown values", () => {
		const reports = effect(`
 h.div.class("transition-shadow").class(ready && "hover:bg-muted active:bg-muted")
 h.div.class("transition-opacity", slow ? "duration-700" : "duration-100", dynamic())
 h.div.class("hover:bg-muted").class("active:bg-muted")`)
		expect(rules(reports)).toEqual(["style-states", "style-states"])
	})
	test("checks DOM property writes, CSS text, spreads and kit option objects", () => {
		const reports = effect(`
 import { Button } from "@maple/views/kit/Button"
 const attrs = {style: {letterSpacing: wide ? "0.5em" : "normal"}}
 Button(h, {...attrs})
 node.style.setProperty("font-weight", strong ? "800" : "500")
 node.style.cssText = "width:" + width + ";border-radius:8%"
 Object.assign(node.style, highlighted ? {boxShadow:"0 2px var(--ink)"} : {})`)
		expect(rules(reports)).toEqual(Array(4).fill("style-states"))
	})
	test("keeps mutually exclusive states separate and accepts resets, loaders and chart data", () => {
		expect(
			effect(`
 const idle = {animationDuration:"1s", animationIterationCount:"infinite"}
 h.div.class(ready ? "transition-shadow" : "hover:bg-muted active:bg-muted")
 h.div.attr("style", styleText({...idle, width: measure()}))
 Object.assign(node.style, {boxShadow:""})
 node.style.setProperty("--series-ink", "#aabbcc")
 const old = {style: {fontWeight: "700"}}
 h.a.attrs({...old, style: "font-weight:500"})
 h.span.attr("style", styleText({...old.style, fontWeight:"500"}))`),
		).toEqual([])
	})
})
