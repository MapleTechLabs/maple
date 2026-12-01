import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "./ast"
import { kitModuleOf } from "./kit-map"
import { HEADER, transform } from "./transform"

const fixtures = join(import.meta.dirname, "fixtures")
const read = (...path: ReadonlyArray<string>): string => readFileSync(join(fixtures, ...path), "utf8")
const inputs = (dir: string): ReadonlyArray<string> =>
	readdirSync(join(fixtures, dir))
		.filter((name) => name.endsWith(".input.ts.txt"))
		.map((name) => name.replace(".input.ts.txt", ""))

// Each rule fixture's input rewrites to its reviewed output, with the TODOs a person must resolve.
const RULE_TODOS = new Map<string, number>([
	["attributes", 0],
	["elements", 0],
	["events", 4],
	["imports", 0],
	["kit", 2],
	["kit-charts", 4],
	["kit-families", 6],
	["kit-lists", 2],
	["kit-overlays", 3],
	["kit-traces", 1],
	["option-import", 0],
	["spreads", 2],
])

describe("rule fixtures", () => {
	for (const name of inputs("rules")) {
		it(`rewrites ${name}`, () => {
			const result = transform(`${name}.ts`, read("rules", `${name}.input.ts.txt`), { header: false })
			expect(result.parseErrors).toEqual([])
			expect(result.code).toBe(read("rules", `${name}.output.ts.txt`))
			expect(result.todos.length).toBe(RULE_TODOS.get(name))
			expect(parse(`${name}.out.ts`, result.code).errors).toEqual([])
		})
	}
})

describe("chart modules", () => {
	it("a chart module is a kit module by package path or relative path, its kit port is not", () => {
		expect(kitModuleOf("@maple/views/charts/pie-chart")).toBe("charts/pie-chart")
		expect(kitModuleOf("../../charts/plot-legend")).toBe("charts/plot-legend")
		expect(kitModuleOf("@maple/views/kit/charts/PieChart")).toBeUndefined()
		expect(kitModuleOf("../kit/charts/PieChart")).toBeUndefined()
	})
})

describe("single rules", () => {
	const one = (source: string): string => transform("x.ts", source, { header: false }).code

	it("chains attributes and handlers, children last", () => {
		expect(one(`h.button([h.Class("btn"), h.OnClick(Go())], ["Go"])`)).toBe(
			`h.button.class("btn").on("click", Go()).children("Go")`,
		)
	})

	it("uses the shorthand when there are no attributes", () => {
		expect(one(`h.span([], [title, " "])`)).toBe(`h.span(title, " ")`)
	})

	it("writes boolean aria values as text", () => {
		expect(one(`h.div([h.AriaHidden(true), h.AriaBusy(isBusy)], [])`)).toBe(
			`h.div.attrs({ "aria-hidden": "true", "aria-busy": isBusy ? "true" : "false" })`,
		)
	})

	it("maps an input callback onto the payload's value", () => {
		expect(one(`h.input([h.OnInput((query) => Typed({ query }))])`)).toBe(
			`h.input.on("input", ({ value: query }) => Typed({ query }))`,
		)
	})

	it("flags a handler argument the payload does not carry", () => {
		const result = transform("x.ts", `h.div([h.OnPointerUp((x) => Up({ x }))], [])`, { header: false })
		expect(result.todos).toEqual(["pointerup payload has no screenX (parameter `x`)"])
	})

	it("adds the Effect UI header lines by default", () => {
		expect(transform("x.ts", `const a = 1\n`).code.startsWith(HEADER)).toBe(true)
	})
})

describe("the recommendation page", () => {
	it("rewrites the deleted Foldkit page to its reviewed port, leaving two TODOs", () => {
		const view = transform("view.ts", read("recommendation", "view.input.ts.txt"))
		const body = transform("view-body.ts", read("recommendation", "view-body.input.ts.txt"))
		expect(view.code).toBe(read("recommendation", "view.output.ts.txt"))
		expect(body.code).toBe(read("recommendation", "view-body.output.ts.txt"))
		expect([...view.todos, ...body.todos]).toHaveLength(2)
		expect(view.todos[0]).toMatch(/^Submodel\.defineView/)
		expect(body.todos[0]).toMatch(/^CopyButton\.view/)
	})
})
