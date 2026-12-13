import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted Effect UI views through the real plugin.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const RULES = [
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

const lint = (source: string): ReadonlyArray<Report> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-ui-kit-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: Object.fromEntries(RULES.map((rule) => [`maple/${rule}`, "error"])),
		}),
	)
	writeFileSync(join(dir, "view.ts"), source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", join(dir, "view.ts")], {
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
