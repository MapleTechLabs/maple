import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Each case starts the linter several times, which adds up past the default five seconds.
setDefaultTimeout(120_000)

// Lints planted files through the rule's factory, the way the published plugin and maple.mjs build it.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")
const FACTORY = join(ROOT, "lib/oxlint-config/plugins/undefined-map.mjs")
const PRELUDE = [
	`declare const params: { service?: string; env?: string; default?: string; pre?: { on?: boolean; other: string } }`,
	`declare const x: string | undefined`,
	`declare const f: (value: string) => number`,
	`declare const probe: string | undefined`,
].join("\n")
// Appended to every program: if the rule did not run over the whole file, this is not reported.
const PROBE = `export const probed = probe === undefined ? undefined : f(probe)`
/** The two shapes the fix writes: a value mapped and unwrapped, and an object spread or left out. */
const mapped = (subject: string, callback: string) =>
	`Option.getOrUndefined(Option.map(Option.fromUndefinedOr(${subject}), ${callback}))`
const spread = (subject: string, callback: string) =>
	`Option.match(Option.fromUndefinedOr(${subject}), { onNone: () => undefined, onSome: ${callback} })`
const PROBE_FIXED = `export const probed = ${mapped("probe", "f")}`

type Options = {
	readonly fix?: boolean
	readonly allowance?: number | readonly [least: number, most: number]
	readonly tsx?: boolean
	readonly name?: string
}

const run = (source: string, options: Options = {}) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple-undefined-map-")))
	const plugin = join(dir, "plugin.mjs")
	writeFileSync(
		plugin,
		`import { noManualUndefinedMap } from ${JSON.stringify(FACTORY)}
export default { meta: { name: "local" }, rules: { "no-manual-undefined-map": noManualUndefinedMap({ allowanceFor: () => ${JSON.stringify(options.allowance ?? 0)}, staleHint: "Run the baseline script." }) } }`,
	)
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			plugins: [],
			jsPlugins: [plugin],
			categories: { correctness: "off" },
			options: { reportUnusedDisableDirectives: "deny", respectEslintDisableDirectives: false },
			rules: { "local/no-manual-undefined-map": "error" },
		}),
	)
	const file = join(dir, options.name ?? (options.tsx === true ? "program.tsx" : "program.ts"))
	const probed = options.allowance === undefined
	const program = probed ? `${source}\n${PROBE}\n` : source
	writeFileSync(file, program)
	const lint = () => {
		const result = spawnSync(OXLINT, ["-c", config, "--format", "unix", file], { encoding: "utf8" })
		const reports = result.stdout.split("\n").filter((line) => line.startsWith(file))
		// No reports must mean a clean file, never a linter that did not run.
		if (
			result.error !== undefined ||
			result.signal !== null ||
			(result.status !== 0 && reports.length === 0)
		)
			throw new Error(`oxlint did not lint the program:\n${result.stderr}\n${result.stdout}`)
		return reports
	}
	const lineOf = (report: string) => Number(report.slice(file.length + 1).split(":")[0])
	const before = lint()
	const probeLine = program.split("\n").length - 1
	if (probed && !before.some((report) => lineOf(report) === probeLine))
		throw new Error(`the rule did not reach the end of the program:\n${before.join("\n")}`)
	// Nested sites overlap, so a fix takes one pass per level, and one more to bring the import in.
	if (options.fix === true)
		for (const _ of [1, 2, 3, 4]) spawnSync(OXLINT, ["-c", config, "--fix", file], { encoding: "utf8" })
	const output = readFileSync(file, "utf8")
	const reports = (options.fix === true ? lint() : before).filter(
		(report) => !probed || lineOf(report) !== output.split("\n").indexOf(PROBE) + 1,
	)
	rmSync(dir, { recursive: true, force: true })
	return { reports, output, lines: reports.map(lineOf) }
}

/** The 1-based lines of `body` (after the prelude) the rule reports. */
const flagged = (body: ReadonlyArray<string>, options: Options = {}) =>
	run([PRELUDE, ...body].join("\n"), options).lines.map((line) => line - PRELUDE.split("\n").length)

const fixed = (body: ReadonlyArray<string>, options: Options = {}) =>
	run(body.join("\n"), { ...options, fix: true })

describe("no-manual-undefined-map: what it reports", () => {
	test("a conditional object spread, in each spelling", () => {
		expect(
			flagged([
				`export const a = { ...(params.service === undefined ? undefined : { service: params.service }) }`,
				`export const b = { ...(params.service !== undefined ? { service: params.service } : undefined) }`,
				`export const c = { ...(params.env !== undefined && { environment: params.env }) }`,
				`export const d = { ...(undefined === x ? undefined : { x }) }`,
				`export const e = { ...(params.pre?.on === undefined ? undefined : { on: params.pre.on }) }`,
			]),
		).toEqual([1, 2, 3, 4, 5])
	})

	test("the value form, on a variable, a member, `this` and a fixed index", () => {
		expect(
			flagged([
				`export const a = x === undefined ? undefined : f(x)`,
				`export const b = [params.env !== undefined ? params.env.length : undefined]`,
				`export class Box { value?: string; size() { return this.value === undefined ? undefined : f(this.value) } }`,
				`declare const row: ReadonlyArray<string | undefined>`,
				`export const d = row[0] === undefined ? undefined : f(row[0])`,
				`export const e = params["env"] === undefined ? undefined : f(params["env"])`,
				// The await belongs to the inner function, so the branch itself does not suspend.
				`export const g = x === undefined ? undefined : async () => f(await Promise.resolve(x))`,
			]),
		).toEqual([1, 2, 3, 5, 6, 7])
	})

	test("a branch that is a condition, not a map, passes", () => {
		expect(
			flagged([
				`declare const row: ReadonlyArray<string | undefined>`,
				`export const a = x === undefined ? undefined : 5`,
				`export const b = { ...(x === undefined ? undefined : { on: true }) }`,
				`export const c = x === undefined ? undefined : x`,
				// This `x` is the callback's own.
				`export const d = x === undefined ? undefined : [1, 2].map((x) => x * 2)`,
				`export const e = row[1] === undefined ? undefined : row[0]`,
			]),
		).toEqual([])
	})

	test("a branch that cannot move into a callback passes", () => {
		expect(
			flagged([
				`export async function a(load: (value: string) => Promise<number>) {`,
				`	return x === undefined ? undefined : await load(x)`,
				`}`,
				`export function* b() {`,
				`	return x === undefined ? undefined : yield x`,
				`}`,
				// Reads another part of the checked object: the check may be narrowing it.
				`export const c = params.pre?.on === undefined ? undefined : params.pre.other`,
				`export const d = { ...(params.env === undefined ? undefined : { env: params.env, service: params.service }) }`,
				// `params` here is the callback's, not the checked one.
				`export const e = params.env === undefined ? undefined : [params].map((params) => params.env)`,
				// The index may be another binding, or have moved, by the second read.
				`declare const rows: Array<string | undefined>`,
				`declare let i: number`,
				`export const g = rows[i] === undefined ? undefined : [0].map((i) => rows[i])`,
				// A direct `eval` reads the names around it, which a callback would change.
				`export const h = x === undefined ? undefined : eval(x)`,
				`export const viaParens = x === undefined ? undefined : (eval)(x)`,
			]),
		).toEqual([])
	})

	test("a member named eval is a map like any other, however it is spaced", () => {
		expect(
			flagged([
				`declare const tools: { eval: (value: string) => number }`,
				`export const a = x === undefined ? undefined : tools . eval(x)`,
				`export const b = x === undefined ? undefined : tools.eval(x)`,
			]),
		).toEqual([2, 3])
	})

	test("a method call or a write on the checked value passes", () => {
		expect(
			flagged([
				`declare const api: { load?: (id: string) => number; count?: number; list?: Array<number>; tag?: (s: TemplateStringsArray) => string }`,
				`declare let y: number | undefined`,
				`export const a = api.load === undefined ? undefined : api.load("a")`,
				`export const b = api.load === undefined ? undefined : (api.load as (id: string) => number)("a")`,
				`export const c = api.load === undefined ? undefined : api.load!("a")`,
				`export const d = api.tag === undefined ? undefined : api.tag\`a\``,
				`export const e = api.count === undefined ? undefined : (api.count += 1)`,
				`export const g = api.count === undefined ? undefined : api.count++`,
				`export const h = api.count === undefined ? undefined : delete api.count`,
				`export const j = api.count === undefined ? undefined : ([api.count] = [2])`,
				`export const k = api.count === undefined ? undefined : ({ n: api.count } = { n: 2 })`,
				`export const l = y === undefined ? undefined : (y = y + 1)`,
				`export const m = api.load === undefined ? undefined : (api.load satisfies (id: string) => number)("a")`,
				`export const n = api.load === undefined ? undefined : (<(id: string) => number>api.load)("a")`,
				`export const o = api.count === undefined ? undefined : ([api.count = 1] = [])`,
				`export const p = api.list === undefined ? undefined : ([...api.list] = [1])`,
				`export const q = y === undefined ? undefined : [1, 2].map(() => { for (y of [3]) {} return y })`,
				`export const r = y === undefined ? undefined : [1, 2].map(() => { for (y in {}) {} return y })`,
				// Type arguments on the callee leave it a method call on `gen`.
				`declare const gen: { make?: <T>(value: T) => T }`,
				`export const s = gen.make === undefined ? undefined : (gen.make<number>)(1)`,
			]),
		).toEqual([])
	})

	test("an enum member under a direct `as const` passes; inside an object it is rewritten", () => {
		expect(
			flagged([
				`enum E { A = "a" }`,
				`export const a = E.A === undefined ? undefined : (E.A as const)`,
				`export const b = E.A === undefined ? undefined : ({ k: E.A } as const)`,
			]),
		).toEqual([3])
	})

	test("a variable assigned again, or a local named `undefined`, passes", () => {
		expect(
			flagged([
				`declare let later: string | undefined`,
				`export const set = () => { later = "now" }`,
				// The branch may assign it before the read; a parameter would hold the old value.
				`export const a = later === undefined ? undefined : (set(), f(later!))`,
				`export const b = later === undefined ? undefined : f(later)`,
				`export const c = (value: string | undefined, undefined: string) => (value === undefined ? undefined : f(value))`,
				// Its module may assign an imported binding, and a loop declares a `var` again each turn.
				`import { live } from "./live"`,
				`export const e = live === undefined ? undefined : f(live)`,
				`export function g() { for (var item of [x]) return item === undefined ? undefined : f(item) }`,
				// The key runs in the async function, where the callback could not await.
				`export async function d() { return x === undefined ? undefined : class { [await Promise.resolve("size")] = f(x) } }`,
			]),
		).toEqual([])
	})

	test("a read that runs later is reported only for a variable never assigned again", () => {
		expect(
			flagged([
				// The callback would hold the value from now; the closure reads it when it runs.
				`export const a = params.env === undefined ? undefined : () => f(params.env!)`,
				`export const b = params.env === undefined ? undefined : class { size = f(params.env!) }`,
				`export const c = params.env === undefined ? undefined : class { static { f(params.env!) } }`,
				`declare let later: string | undefined`,
				`export const set = () => { later = "now" }`,
				`export const d = later === undefined ? undefined : () => f(later!)`,
				`export const e = (given?: string) => { given ??= "x"; return given === undefined ? undefined : () => f(given!) }`,
				`export const g = x === undefined ? undefined : () => f(x)`,
				`export const h = (given?: string) => (given === undefined ? undefined : () => f(given))`,
				`export const i = (given = "x" as string | undefined) => (given === undefined ? undefined : () => f(given))`,
				`export const j = x === undefined ? undefined : class { size = f(x) }`,
				`export function* k() { for (const item of [x]) yield item === undefined ? undefined : () => f(item) }`,
			]),
		).toEqual([8, 9, 10, 11, 12])
	})

	test("`this` is a root like any other", () => {
		expect(
			flagged([
				`export class Box {`,
				`	value?: string`,
				`	pre?: { on?: string; other: string }`,
				`	now() { return this.value === undefined ? undefined : f(this.value) }`,
				`	later() { return this.value === undefined ? undefined : () => f(this.value!) }`,
				`	other() { return this.value === undefined ? undefined : { size(this: { value: string }) { return f(this.value) } } }`,
				`	field() { return this.value === undefined ? undefined : class { value = "inner"; size = f(this.value) } }`,
				// Reads another part of `this`: the check may be narrowing it.
				`	narrowed() { return this.pre?.on === undefined ? undefined : f(this.pre.on + this.pre.other) }`,
				`}`,
			]),
		).toEqual([4])
	})

	test("a component of the checked object rendered in the branch passes", () => {
		expect(
			flagged(
				[
					`declare const ui: { Box?: ((props: { n: number }) => null) & { n: number } }`,
					`export const a = ui.Box === undefined ? undefined : <ui.Box n={ui.Box.n} />`,
				],
				{ tsx: true },
			),
		).toEqual([])
	})

	test("other absence checks pass", () => {
		expect(
			flagged([
				`declare const n: string | null`,
				`export const a = n === null ? undefined : f(n)`,
				`export const b = n == null ? undefined : f(n)`,
				`export const c = x ? { x } : undefined`,
				`export const d = { ...(x ? { x } : undefined) }`,
				`export const e = x === undefined ? null : f(x)`,
				`export const g = x === undefined ? [] : [x]`,
				// Outside a spread `&&` yields `false`, which is not an omitted key.
				`export const h = x !== undefined && f(x)`,
				`export const i = x !== undefined && params.env !== undefined ? f(x) : undefined`,
			]),
		).toEqual([])
	})
})

describe("no-manual-undefined-map: the fix", () => {
	test("spreads become Option.match, values Option.map, and both join the effect import once", () => {
		const { output, reports } = fixed([
			`import { Effect } from "effect"`,
			PRELUDE,
			`export const a = {`,
			`	...(params.service === undefined ? undefined : { service: params.service }),`,
			`	...(params.env !== undefined && { environment: params.env }),`,
			`	...(x !== undefined ? { x } : undefined),`,
			`	...(params.pre?.on === undefined ? undefined : { on: params.pre.on }),`,
			`}`,
			`export const b = Effect.succeed(x === undefined ? undefined : f(x))`,
		])
		expect(reports).toEqual([])
		expect(output.split("\n")[0]).toBe(`import { Effect, Option } from "effect"`)
		expect(output).toContain(`...(${spread("params.service", "(service) => ({ service })")}),`)
		expect(output).toContain(`...(${spread("params.env", "(env) => ({ environment: env })")}),`)
		expect(output).toContain(`...(${spread("x", "(x) => ({ x })")}),`)
		expect(output).toContain(`...(${spread("params.pre?.on", "(on) => ({ on })")}),`)
		expect(output).toContain(`Effect.succeed(${mapped("x", "f")})`)
		expect(output).toContain(PROBE_FIXED)
	})

	test("a new import goes after the last import and after a directive", () => {
		const afterImports = fixed([
			`// @ts-expect-error the comment stays on this import`,
			`import type { Effect } from "effect"`,
			`import { join } from "node:path"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : join(x)`,
		]).output.split("\n")
		expect(afterImports.slice(0, 4)).toEqual([
			`// @ts-expect-error the comment stays on this import`,
			`import type { Effect } from "effect"`,
			`import { join } from "node:path"`,
			`import { Option } from "effect"`,
		])
		const afterDirective = fixed([
			`"use client"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(afterDirective.output.split("\n").slice(0, 2)).toEqual([
			`"use client"`,
			`import { Option } from "effect"`,
		])
		const bare = fixed([PRELUDE, `export const a = x === undefined ? undefined : f(x)`]).output
		expect(bare.split("\n")[0]).toBe(`import { Option } from "effect"`)
		expect(bare.match(/Option \}/g)).toHaveLength(1)
	})

	test("a new import keeps the lines around it whole", () => {
		const site = `export const a = x === undefined ? undefined : f(x)`
		const added = `import { Option } from "effect"`
		const top = (lines: ReadonlyArray<string>, eol = "\n") => {
			const { output, reports } = run([...lines, ...PRELUDE.split("\n"), site].join(eol), { fix: true })
			expect([lines, reports]).toEqual([lines, []])
			return output.split(eol).slice(0, output.split(eol).indexOf(PRELUDE.split("\n")[0] ?? ""))
		}
		for (const lines of [
			[`import { join } from "node:path" // the comment stays on this import`],
			[`// @ts-nocheck`],
			[`// @ts-check`],
			[`/// <reference types="node" />`],
			[`/* @jsx h */`],
			[`/**`, ` * The page.`, ` * @jsxImportSource hono/jsx`, ` */`],
			[`#!/usr/bin/env bun`],
			[`#!/usr/bin/env bun`, `// @ts-nocheck`, `"use strict"`],
		])
			expect(top(lines)).toEqual([...lines, added])
		// A comment that only describes the file is not a pragma: the import goes above it.
		expect(top([`// Helpers for the page.`])).toEqual([added, `// Helpers for the page.`])
		// Code or a comment that runs on past the line moves down whole.
		expect(
			top([`import { join } from "node:path"; export const joined = {`, `	path: join("a"),`, `}`]),
		).toEqual([
			`import { join } from "node:path";`,
			added,
			` export const joined = {`,
			`	path: join("a"),`,
			`}`,
		])
		expect(top([`"use strict"; export const list = [`, `	1,`, `]`])).toEqual([
			`"use strict";`,
			added,
			` export const list = [`,
			`	1,`,
			`]`,
		])
		expect(top([`import { join } from "node:path" /* joins`, ` paths */`])).toEqual([
			`import { join } from "node:path"`,
			added,
			` /* joins`,
			` paths */`,
		])
		expect(top([`import { join } from "node:path"`], "\r\n")).toEqual([
			`import { join } from "node:path"`,
			added,
		])
	})

	test("a file the import cannot go into is reported, not rewritten", () => {
		const site = `export const a = x === undefined ? undefined : f(x)`
		// The comment speaks about the line after it, which the import would become.
		const targeted = fixed([
			`import { join } from "node:path" // @ts-expect-error the next line`,
			PRELUDE,
			site,
		])
		expect(targeted.reports).toHaveLength(1)
		expect(targeted.output).toContain(site)
		const commonJs = fixed([PRELUDE, site], { name: "program.cts" })
		expect(commonJs.reports).toHaveLength(1)
		expect(commonJs.output).not.toContain(`import {`)
		// The message promises `--fix` only where a fix is attached.
		expect(commonJs.reports[0]).toContain("cannot be imported from `effect` in this file")
		expect(commonJs.reports[0]).not.toContain("rewrites it")
		expect(run([PRELUDE, site].join("\n")).reports[0]).toContain("`oxlint --fix` rewrites it")
		// A `.js` file with no module syntax may be CommonJS, where an import does not parse.
		const script = fixed([`const s = "abc"`, `module.exports = s === undefined ? undefined : s.length`], {
			name: "program.js",
			allowance: 0,
		})
		expect(script.reports).toHaveLength(1)
		expect(script.output).not.toContain(`import {`)
		const moduleJs = fixed(
			[`export const s = "abc"`, `export const size = s === undefined ? undefined : s.length`],
			{ name: "program.js", allowance: 0 },
		)
		expect(moduleJs.reports).toEqual([])
		expect(moduleJs.output.split("\n")[0]).toBe(`import { Option } from "effect"`)
		// A `.ts` file with no module syntax is a script: an import would hide its names from other files.
		const lines = [`const s = "abc"`, `const size = s === undefined ? undefined : s.length`]
		const tsScript = fixed(lines, { allowance: 0 })
		expect(tsScript.reports).toHaveLength(1)
		expect(tsScript.output).not.toContain(`import {`)
		const moduleTs = fixed(lines, { name: "program.mts", allowance: 0 })
		expect(moduleTs.reports).toEqual([])
		expect(moduleTs.output.split("\n")[0]).toBe(`import { Option } from "effect"`)
	})

	test("a use left without its import gets the import back", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`export const earlier = ${mapped("x", "f")}`,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(reports).toEqual([])
		expect(output.split("\n")[0]).toBe(`import { Option } from "effect"`)
		expect(output).toContain(`export const a = ${mapped("x", "f")}`)
	})

	test("a file where Option already means something else is reported, not rewritten", () => {
		for (const taken of [
			`import type { Option } from "effect"`,
			`import { Option } from "./helpers"`,
			`const Option = { map: () => 1 }`,
			`declare const lib: { Option: number }\nconst { Option } = lib`,
			`export const g = (Option: number) => Option`,
		]) {
			const { output, reports } = fixed([
				taken,
				PRELUDE,
				`export const a = x === undefined ? undefined : f(x)`,
			])
			expect(reports).toHaveLength(1)
			expect(reports[0]).toContain("Rewrite this one by hand")
			expect(output).toContain(`export const a = x === undefined ? undefined : f(x)`)
		}
		const namespace = fixed([
			`import * as Option from "effect/Option"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(namespace.output.match(/^import /gm)).toHaveLength(1)
		// The import is there, but at this site the name is the parameter.
		const shadowed = fixed([
			`import { Option } from "effect"`,
			PRELUDE,
			`export const a = (value: string | undefined, Option: number) => (value === undefined ? undefined : f(value) + Option)`,
		])
		expect(shadowed.reports).toHaveLength(1)
		expect(shadowed.output).toContain(`value === undefined ? undefined : f(value) + Option`)
		// Prose that says the name binds nothing.
		const prose = fixed([
			`// Schema.optional(X) decodes to an Option of X.`,
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(prose.reports).toEqual([])
		expect(prose.output).toContain(`export const a = ${mapped("x", "f")}`)
		// A property of that name on something else is not the binding.
		const property = fixed([
			`import { Schema } from "effect"`,
			PRELUDE,
			`export const S = Schema.Option(Schema.String)`,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(property.reports).toEqual([])
		expect(property.output.split("\n")[0]).toBe(`import { Schema, Option } from "effect"`)
		expect(namespace.output).toContain(`export const a = ${mapped("x", "f")}`)
	})

	test("a branch that is one call becomes the function itself, when nothing is lost", () => {
		const { output, reports } = fixed([
			`import { String as Str } from "effect"`,
			`import { pipe } from "effect"`,
			`import { service } from "./service"`,
			`import * as helpers from "./helpers"`,
			`import * as Text from "effect/String"`,
			PRELUDE,
			`declare const api: { size: (value: string) => number }`,
			`declare const n: number | undefined`,
			`declare const g: <A>(value: A) => A`,
			`declare const maybe: ((value: string) => string) | undefined`,
			`export const a = x === undefined ? undefined : Str.trim(x)`,
			`export const b = n === undefined ? undefined : Math.floor(n)`,
			// A method may read `this`; `!`, `as`, `?.`, type arguments and comments would be dropped.
			`export const c = x === undefined ? undefined : api.size(x)`,
			`export const d = x === undefined ? undefined : f(x)!`,
			`export const e = x === undefined ? undefined : g<string>(x)`,
			`export const h = x === undefined ? undefined : f(/* trimmed upstream */ x)`,
			`export const i = x === undefined ? undefined : f(x, 1)`,
			`export const j = x === undefined ? undefined : maybe?.(x)`,
			// A method may read `this`, and so may a function of some other module; one of `effect` does not.
			`export const k = x === undefined ? undefined : service.convert(x)`,
			`export const l = x === undefined ? undefined : helpers.clean(x)`,
			`export const t = x === undefined ? undefined : Text.trim(x)`,
			// Read only when the value is present, so a `const` further down is not read too early.
			`export const m = x === undefined ? undefined : later(x)`,
			`export const o = x === undefined ? undefined : hoisted(x)`,
			// A function from `effect` is not a module: `bind` needs it as the receiver.
			`export const p = x === undefined ? undefined : pipe.bind(x)`,
			`export const q = x === undefined ? undefined : String.call(x)`,
			`export const r = x === undefined ? undefined : pipe.toString(x)`,
			// A function declaration can be called before the `const` above it has run; an arrow cannot.
			`export function early(value: string | undefined) {`,
			`	return value === undefined ? undefined : f(value)`,
			`}`,
			`export const arrow = (value: string | undefined) => (value === undefined ? undefined : f(value))`,
			`const later = (value: string) => value`,
			`function hoisted(value: string) { return value }`,
		])
		expect(reports).toEqual([])
		expect(output).toContain(`a = ${mapped("x", "Str.trim")}`)
		expect(output).toContain(`b = ${mapped("n", "Math.floor")}`)
		expect(output).toContain(`c = ${mapped("x", "(x) => api.size(x)")}`)
		expect(output).toContain(`d = ${mapped("x", "(x) => f(x)!")}`)
		expect(output).toContain(`e = ${mapped("x", "(x) => g<string>(x)")}`)
		expect(output).toContain(`h = ${mapped("x", "(x) => f(/* trimmed upstream */ x)")}`)
		expect(output).toContain(`i = ${mapped("x", "(x) => f(x, 1)")}`)
		expect(output).toContain(`j = ${mapped("x", "(x) => maybe?.(x)")}`)
		expect(output).toContain(`k = ${mapped("x", "(x) => service.convert(x)")}`)
		expect(output).toContain(`l = ${mapped("x", "(x) => helpers.clean(x)")}`)
		expect(output).toContain(`t = ${mapped("x", "Text.trim")}`)
		expect(output).toContain(`m = ${mapped("x", "(x) => later(x)")}`)
		expect(output).toContain(`o = ${mapped("x", "hoisted")}`)
		expect(output).toContain(`p = ${mapped("x", "(x) => pipe.bind(x)")}`)
		expect(output).toContain(`q = ${mapped("x", "(x) => String.call(x)")}`)
		expect(output).toContain(`r = ${mapped("x", "(x) => pipe.toString(x)")}`)
		expect(output).toContain(`return ${mapped("value", "(value) => f(value)")}`)
		expect(output).toContain(`=> (${mapped("value", "f")})`)
	})

	test("a function declared in one `case` and read from another keeps its arrow", () => {
		const { output } = fixed([
			PRELUDE,
			`declare const mode: number`,
			`switch (mode) {`,
			`	case 0:`,
			`		const counted = (value: string) => value.length`,
			`		break`,
			`	case 1: {`,
			`		const run = (value: string | undefined) => (value === undefined ? undefined : counted(value))`,
			`		run(x)`,
			`	}`,
			`}`,
		])
		expect(output).toContain(mapped("value", "(value) => counted(value)"))
	})

	test("the parameter never captures a name the branch already reads", () => {
		const { output } = fixed([
			PRELUDE,
			`declare const env: string`,
			`declare const service: number`,
			`export const a = params.env === undefined ? undefined : params.env + env`,
			`export const b = params["env"] === undefined ? undefined : f(params["env"])`,
			`export const c = params.default === undefined ? undefined : f(params.default)`,
			`export const d = params.service === undefined ? undefined : (JSON.parse(params.service) as typeof service)`,
		])
		expect(output).toContain(mapped("params.env", "(value) => value + env"))
		expect(output).toContain(mapped(`params["env"]`, "f"))
		expect(output).toContain(mapped("params.default", "f"))
		expect(output).toContain(mapped("params.service", "(value) => JSON.parse(value) as typeof service"))
	})

	test("a component named like the parameter is not captured", () => {
		const { output } = fixed(
			[
				PRELUDE,
				`declare const Icon: (props: { render: unknown }) => null`,
				`declare const slots: { Icon?: string }`,
				`export const a = slots.Icon === undefined ? undefined : <Icon render={slots.Icon} />`,
			],
			{ tsx: true },
		)
		expect(output).toContain(mapped("slots.Icon", "(value) => <Icon render={value} />"))
	})

	test("a branch that would read as a block or as two arguments is parenthesised", () => {
		const { output } = fixed([
			PRELUDE,
			`export const a = x === undefined ? undefined : ({ kind: "a", x } as const)`,
			`export const b = x === undefined ? undefined : (f(x), x.length)`,
			`export const c = x === undefined ? undefined : { x }.x`,
		])
		expect(output).toContain(mapped("x", `(x) => ({ kind: "a", x } as const)`))
		expect(output).toContain(mapped("x", "(x) => (f(x), x.length)"))
		expect(output).toContain(mapped("x", "(x) => ({ x }.x)"))
	})

	test("a `__proto__` key keeps its long form", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`declare const bag: { __proto__?: object; id?: string }`,
			`export const a = { ...(bag.__proto__ === undefined ? undefined : { __proto__: bag.__proto__ }) }`,
			`export const b = { ...(bag.id === undefined ? undefined : { id: bag.id }) }`,
		])
		expect(reports).toEqual([])
		expect(output).toContain(spread("bag.__proto__", "(__proto__) => ({ __proto__: __proto__ })"))
		expect(output).toContain(spread("bag.id", "(id) => ({ id })"))
	})

	test("nested sites convert level by level", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`export const a = x === undefined ? undefined : { ...(params.env === undefined ? undefined : { env: params.env }), x }`,
		])
		expect(reports).toEqual([])
		expect(output).toContain(
			mapped("x", `(x) => ({ ...(${spread("params.env", "(env) => ({ env })")}), x })`),
		)
	})

	test("a comment the rewrite would drop is left for a person, and the next site still gets the import", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`export const a = x === undefined`,
			`	? undefined`,
			`	: // parsed later`,
			`		f(x)`,
			`export const b = params.env === undefined ? undefined : { env: /* raw */ params.env }`,
			`export const c = x === undefined ? undefined : f(x)`,
		])
		expect(reports).toHaveLength(2)
		expect(reports.every((report) => report.includes("a comment would be lost"))).toBe(true)
		expect(output).toContain(`// parsed later`)
		expect(output).toContain(`/* raw */`)
		expect(output.split("\n")[0]).toBe(`import { Option } from "effect"`)
		expect(output).toContain(`export const c = ${mapped("x", "f")}`)
	})

	test("a disabled site is left alone, and the next site still gets the import", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`// oxlint-disable-next-line local/no-manual-undefined-map -- the literal union widens`,
			`export const a = x === undefined ? undefined : f(x)`,
			`export const b = x === undefined ? undefined : f(x) // oxlint-disable-line local/no-manual-undefined-map -- same`,
			`export const c = x === undefined ? undefined : f(x)`,
		])
		expect(reports).toEqual([])
		expect(output).toContain(`export const a = x === undefined ? undefined : f(x)`)
		expect(output).toContain(`export const b = x === undefined ? undefined : f(x) //`)
		expect(output.split("\n")[0]).toBe(`import { Option } from "effect"`)
		expect(output).toContain(`export const c = ${mapped("x", "f")}`)
	})
})

describe("no-manual-undefined-map: allowances", () => {
	const two = [
		PRELUDE,
		`export const a = x === undefined ? undefined : f(x)`,
		`export const b = { ...(x !== undefined && { x }) }`,
	]

	test("a file at its allowance passes; over it, every site is reported with the count", () => {
		expect(run(two.join("\n"), { allowance: 2 }).reports).toEqual([])
		const { reports } = run([...two, `export const c = x === undefined ? undefined : f(x)`].join("\n"), {
			allowance: 2,
		})
		expect(reports).toHaveLength(3)
		expect(reports[0]).toContain("may keep 2 of these")
		expect(reports[0]).toContain("now has 3")
	})

	test("a file under its allowance is reported once, so the allowance is lowered", () => {
		const under = run(two.join("\n"), { allowance: 3 }).reports
		expect(under).toHaveLength(1)
		expect(under[0]).toContain("listed with 3")
		expect(under[0]).toContain("now has 2")
		expect(under[0]).toContain("Run the baseline script.")
		// A disabled region elsewhere in the file must not swallow the report.
		const beside = run(
			[
				...two,
				`/* oxlint-disable local/no-manual-undefined-map */`,
				`export const c = x === undefined ? undefined : f(x)`,
			].join("\n"),
			{ allowance: 3 },
		).reports
		expect(beside).toHaveLength(1)
		expect(beside[0]).toContain("listed with 3")
		// The last site is gone, and so is every visitor's reason to look at the file.
		const none = run([PRELUDE, `export const a = 1`].join("\n"), { allowance: 1 }).reports
		expect(none).toHaveLength(1)
		expect(none[0]).toContain("now has 0")
		// Emptied altogether: there is no first character to point at.
		const emptied = run("", { allowance: 1 }).reports
		expect(emptied).toHaveLength(1)
		expect(emptied[0]).toContain("now has 0")
		// A directive that leads the file covers every statement, and still the entry must be lowered.
		const covered = run(
			[
				`/* oxlint-disable local/no-manual-undefined-map */`,
				PRELUDE,
				`export const a = x === undefined ? undefined : f(x)`,
			].join("\n"),
			{ allowance: 1 },
		).reports
		expect(covered).toHaveLength(1)
		expect(covered[0]).toContain("now has 0")
	})

	test("a window holds while other branches change the count, and no further", () => {
		const three = [...two, `export const c = x === undefined ? undefined : f(x)`].join("\n")
		expect(run(two.join("\n"), { allowance: [2, 3] }).reports).toEqual([])
		expect(run(three, { allowance: [2, 3] }).reports).toEqual([])
		expect(run(three, { allowance: [1, 2] }).reports).toHaveLength(3)
		const under = run(two.join("\n"), { allowance: [3, 4] }).reports
		expect(under).toHaveLength(1)
		expect(under[0]).toContain("listed with 3")
	})

	test("a disabled site is not counted, and its directive still counts as used", () => {
		const withDisabled = [
			...two,
			`// oxlint-disable-next-line local/no-manual-undefined-map -- the literal union widens`,
			`export const c = x === undefined ? undefined : f(x)`,
		].join("\n")
		expect(run(withDisabled, { allowance: 2 }).reports).toEqual([])
		expect(run(withDisabled, { allowance: 1 }).reports).toHaveLength(2)
		// A directive on a line with no site is the only thing oxlint may call unused.
		const unused = run(
			[PRELUDE, `// oxlint-disable-next-line local/no-manual-undefined-map`, `export const a = 1`].join(
				"\n",
			),
			{
				allowance: 0,
			},
		)
		expect(unused.reports).toHaveLength(1)
		expect(unused.reports[0]).toContain("Unused")
	})
})

describe("no-manual-undefined-map: disable comments", () => {
	const RULE = "local/no-manual-undefined-map"
	const site = (name: string) => `export const ${name} = x === undefined ? undefined : f(x)`
	// One site is always live. A second live site takes the file over its allowance of one, so
	// both are reported with the count; a site only one side calls disabled gives another result.
	const live = (lines: ReadonlyArray<string>) => {
		const reports = run([PRELUDE, site("first"), ...lines].join("\n"), { allowance: 1 }).reports.filter(
			(report) => !report.includes("Unused"),
		)
		for (const report of reports) expect(report).toContain(`now has ${reports.length}`)
		return reports.length
	}

	test("the rule calls a site disabled exactly when oxlint drops its report", () => {
		const disabled: ReadonlyArray<ReadonlyArray<string>> = [
			[`// oxlint-disable-next-line ${RULE} -- the literal union widens`, site("s")],
			[`// oxlint-disable-next-line`, site("s")],
			[`// oxlint-disable-next-line other/rule, ${RULE}`, site("s")],
			[`/* oxlint-disable-next-line ${RULE}`, `*/`, site("s")],
			[`${site("s")} // oxlint-disable-line ${RULE}`],
			// The reason starts at the first `--`, spaced or not.
			[`// oxlint-disable-next-line -- every rule, with a reason`, site("s")],
			[`// oxlint-disable-next-line ${RULE}--the literal union widens`, site("s")],
			// A region for all rules and a region for one rule close only on their own kind.
			[`/* oxlint-disable */`, site("s"), `/* oxlint-enable ${RULE} */`, site("t")],
			[`/* oxlint-disable ${RULE} */`, site("s"), `/* oxlint-enable */`, site("t")],
			[`/* oxlint-disable ${RULE} */`, site("s"), `/* oxlint-enable other/rule */`, site("t")],
		]
		for (const lines of disabled) expect([lines, live(lines)]).toEqual([lines, 0])
		const one: ReadonlyArray<ReadonlyArray<string>> = [
			[`/* oxlint-disable */`, site("s"), `/* oxlint-enable */`, site("t")],
			[`/* oxlint-disable ${RULE} */`, site("s"), `/* oxlint-enable ${RULE} */`, site("t")],
			// A region covers a site it starts inside of.
			[
				`export const s = x === undefined ? undefined : /* oxlint-disable ${RULE} */ f(x)`,
				`/* oxlint-enable ${RULE} */`,
				site("t"),
			],
			[`// oxlint-disable-next-line no-manual-undefined-map`, site("s")],
			[`// oxlint-disable-next-line other/no-manual-undefined-map`, site("s")],
			[`// eslint-disable-next-line ${RULE}`, site("s")],
			[`// oxlint-disable-next-line: ${RULE}`, site("s")],
			[`// oxlint-disable-next-line other/rule-- ${RULE}`, site("s")],
			[`/** oxlint-disable-next-line ${RULE} */`, site("s")],
			[`// oxlint-disable-next-line ${RULE}`, ``, site("s")],
			[`/* oxlint-disable-line ${RULE} */ ${site("s")}`],
			[`${site("s")} /* oxlint-disable ${RULE} */`, `/* oxlint-enable ${RULE} */`],
			// A `-line` comment covers a site that starts in its line, not one that runs through it.
			[
				`export const s = x === undefined // oxlint-disable-next-line ${RULE}`,
				`	? undefined : f(x)`,
			],
			[`export const s = x === undefined`, `	? undefined : f(x) // oxlint-disable-line ${RULE}`],
			[
				`export const s = x === undefined ? undefined : {`,
				`	// oxlint-disable-next-line ${RULE}`,
				`	inner: x === undefined ? undefined : f(x),`,
				`	x }`,
			],
		]
		for (const lines of one) expect([lines, live(lines)]).toEqual([lines, 2])
	})
})

describe("no-manual-undefined-map: the fixed code", () => {
	test("typechecks under strict and exactOptionalPropertyTypes, with the same types as before", () => {
		const program = [
			`import { Effect } from "effect"`,
			PRELUDE,
			`export const a: { service?: string; environment?: string; on?: boolean } = {`,
			`	...(params.service === undefined ? undefined : { service: params.service }),`,
			`	...(params.env !== undefined && { environment: params.env }),`,
			`	...(params.pre?.on === undefined ? undefined : { on: params.pre.on }),`,
			`}`,
			`export const b: number | undefined = x === undefined ? undefined : f(x)`,
			`export const c: Effect.Effect<number | undefined> = Effect.succeed(x === undefined ? undefined : f(x))`,
			`export const d: { readonly kind: "a"; readonly x: string } | undefined = x === undefined ? undefined : ({ kind: "a", x } as const)`,
			`export class Box { value?: string; size(): number | undefined { return this.value === undefined ? undefined : f(this.value) } }`,
		]
		const { output, reports } = fixed(program)
		expect(reports).toEqual([])
		expect(output).not.toContain("=== undefined")
		// Under the repo's node_modules so `effect` resolves.
		const dir = mkdtempSync(join(ROOT, "node_modules/.cache-undefined-map-"))
		writeFileSync(join(dir, "program.ts"), output)
		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					exactOptionalPropertyTypes: true,
					noEmit: true,
					skipLibCheck: true,
					module: "preserve",
					moduleResolution: "bundler",
					target: "es2023",
				},
				include: ["program.ts"],
			}),
		)
		const check = spawnSync(join(ROOT, "node_modules/.bin/tsrs"), ["-p", join(dir, "tsconfig.json")], {
			encoding: "utf8",
		})
		rmSync(dir, { recursive: true, force: true })
		expect(check.stdout + check.stderr).toBe("")
		expect(check.status).toBe(0)
	})
})
