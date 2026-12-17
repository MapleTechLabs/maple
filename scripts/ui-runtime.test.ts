import { variants } from "../packages/ui/src/lib/variants"
import { checkVariants } from "./ui-variants"
import { expect, spyOn, test } from "bun:test"
import { uiRuntimeChecks } from "./ui-runtime-plugin.mjs"
import { checkStyle } from "./ui-runtime.mjs"

const finish = (callback: () => void) => callback()
const plugin = uiRuntimeChecks({ test: true })
const page = "/repo/apps/web/src/pages/sample.ts"

// Execute the instrumented fixture with a tiny builder. Only the import path changes
// when loading from a data URL instead of the workspace.
const fixture = async (code: string, id = page) => {
	const result = plugin.transform(code, id)
	if (!result) throw new Error("Missing runtime checks")
	const source = result.code
		.replace(
			'import { onTestFinished as __mapleFinish } from "vitest";',
			"const __mapleFinish = callback => callback()",
		)
		.replace(/(\.\.\/)+scripts\/ui-runtime\.mjs/, new URL("./ui-runtime.mjs", import.meta.url).href)
		.replace(
			'import { Badge as Chip } from "@maple/views/kit/Display"',
			"const Chip = (h, props) => props",
		)
	return import("data:text/javascript;base64," + Buffer.from(source).toString("base64"))
}

test("computed classes and indirect attributes are checked at the original call site", async () => {
	const view = await fixture(`// 🍁
 export function draw(h, read) { return h.a.attrs(read()) }
 export function label(h, state) { return h.span.class(state.join(" ")) }
 export function paint(h, style) { return h.div.attr("style",style) }`)
	const identity = (value: unknown) => value
	const h = {
		a: { attrs: identity },
		span: { class: identity },
		div: { attr: (_key: string, value: string) => value },
	}
	const original = { class: "truncate", style: "color: var(--primary)" }
	let reads = 0
	expect(
		view.draw(h, () => {
			reads++
			return original
		}),
	).toBe(original)
	expect(reads).toBe(1)
	expect(() => view.draw(h, () => ({ class: "underline" }))).toThrow("sample.ts:2 maple/no-raw-link")
	expect(() => view.label(h, ["size-2", "rounded-dot", "bg-primary"])).toThrow("no-handrolled-kit-look")
	expect(() => view.paint(h, "border-radius: 12%")).toThrow("no-arbitrary-radius")
})

test("aliased kit calls check the actual options, including spreads", async () => {
	const view = await fixture(`import { Badge as Chip } from "@maple/views/kit/Display"
 export const draw = (h, options) => Chip(h, { ...options })`)
	expect(() => view.draw({}, { className: "md:text-primary" })).toThrow("kit-class-layout-only")
	expect(() => view.draw({}, { className: "w-4 shrink-0" })).not.toThrow()
})

test("DOM writes and styles assigned in bulk enforce the same tokens", async () => {
	const view = await fixture(`
 export const write = (node, ink) => node.style.backgroundColor = ink
 export const assign = (node, style) => Object.assign(node.style, style)
 export const set = (node, size) => node.style.setProperty("font-weight", size)
 export const name = (node, classes) => node.className = classes`)
	const node = { style: {} }
	expect(() => view.write(node, "#123456")).toThrow("no-raw-color")
	expect(() => view.assign(node, { boxShadow: "0 1px var(--ink)" })).toThrow("no-raw-shadow")
	expect(() => view.set(node, "700")).toThrow("font-weight-scale")
	expect(() => view.name(node, "text-foreground/30")).toThrow("no-faded-text")
	expect(node.style).toEqual({})
})

test("kit internals own their appearance and still follow token rules", async () => {
	const view = await fixture(
		"export const draw = (h, value) => h.a.class(value)",
		"/repo/packages/views/src/kit/Link.ts",
	)
	const h = { a: { class: (value: string) => value } }
	expect(view.draw(h, "underline")).toBe("underline")
	expect(() => view.draw(h, "text-rose-500")).toThrow("no-raw-color")
})

test("checks utility variants, paired states and animation durations", () => {
	for (const [value, rule] of [
		["dark:shadow-xl", "no-raw-shadow"],
		["md:text-[15px]", "no-arbitrary-text-size"],
		["gap-[13px]", "no-arbitrary-spacing"],
		["bg-surface-missing", "no-unknown-color-token"],
		["disabled:opacity-70", "disabled-opacity"],
		["hover:text-primary", "hover-needs-active"],
		["transition-colors", "instant-state"],
		["backdrop-blur-xl", "max-blur"],
		["transition-opacity duration-500", "max-animation-duration"],
	] as const)
		expect(() => checkStyle(value, "class", "", page, finish)).toThrow(rule)
})

test("only data colours pass through their dedicated CSS properties", () => {
	const data =
		"--series-color: #12abcd; background-color: var(--series-color); width: 42%; animation: load 2s infinite"
	expect(checkStyle(data, "style", "", page, finish)).toBe(data)
	expect(() => checkStyle(data + "; background: red", "style", "", page, finish)).toThrow("no-raw-color")
	expect(() =>
		checkStyle("color: var(--primary); transition: opacity .4s", "style", "", page, finish),
	).toThrow("max-animation-duration")
	expect(() =>
		checkStyle({ className: "px-2", style: { letterSpacing: "1px" } }, "options", "kit", page, finish),
	).toThrow("tracking-tokens")
})

test("a view can finish rendering before Vitest reports the violation", () => {
	const callbacks: Array<() => void> = []
	const value = { style: "color: #987654" }
	expect(checkStyle(value, "attrs", "div", page, (callback: () => void) => callbacks.push(callback))).toBe(
		value,
	)
	expect(callbacks).toHaveLength(1)
	expect(() => callbacks[0]?.()).toThrow("maple/no-raw-color")
})

test("development reports once per site and rule without logging input", () => {
	const error = spyOn(console, "error").mockImplementation(() => {})
	try {
		const value = "color: #987654"
		for (let i = 0; i < 2; i++) expect(checkStyle(value, "style", "", page)).toBe(value)
		expect(error.mock.calls).toEqual([["[runtime-ui] " + page + " maple/no-raw-color"]])
	} finally {
		error.mockRestore()
	}
})

test("only development and test builds instrument dashboard sources", () => {
	expect(plugin.apply).toBe("serve")
	for (const path of [
		"apps/landing/src/sample.ts",
		"apps/web/src/sample.test.ts",
		"packages/ui/src/sample.d.ts?raw",
		"apps/web/node_modules/sample.ts",
	])
		expect(plugin.transform("h.a.class(look)", path)).toBeUndefined()
	expect(plugin.transform("h.div.attrs({title: value})", page)).toBeUndefined()
})

test("variant checks cover combinations with boolean, array and omitted default conditions", () => {
	const build = variants("block", {
		variants: {
			size: { sm: "", lg: "" },
			raised: { true: "", false: "" },
			focus: { true: "active:bg-muted", false: "" },
		},
		defaultVariants: { size: "sm", raised: false, focus: true },
		compoundVariants: [{ size: ["lg"], raised: true, class: "hover:bg-muted" }],
	})
	expect(() => checkVariants(build, "chip")).toThrow("hover-needs-active")
})

test("invalid geometry fails before the browser can drop the declaration", () => {
	for (const value of ["NaNpx", "-Infinity%", "translateX(undefinedpx)", "scale(NaN)"]) {
		expect(() => checkStyle(value, "property", "transform", page, finish)).toThrow("invalid-style-number")
	}
	expect(() =>
		checkStyle(
			{ width: "0px", top: "-12.125px", transform: "translate(50%, 0)" },
			"style",
			"",
			page,
			finish,
		),
	).not.toThrow()
})

test("inline motion checks follow the final animation duration and iteration count", () => {
	const loader = { animation: "spin 2s infinite", animationDuration: "1s" }
	expect(checkStyle(loader, "style", "", page, finish)).toBe(loader)
	expect(() =>
		checkStyle("animation: enter 1s infinite; animation-iteration-count: 1", "style", "", page, finish),
	).toThrow("max-animation-duration")
})
