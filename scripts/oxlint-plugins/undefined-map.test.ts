import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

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
const PROBE_FIXED = `export const probed = UndefinedOr.map(probe, (probe) => f(probe))`

type Options = { readonly fix?: boolean; readonly allowance?: number; readonly tsx?: boolean }

const run = (source: string, options: Options = {}) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple-undefined-map-")))
	const plugin = join(dir, "plugin.mjs")
	writeFileSync(
		plugin,
		`import { noManualUndefinedMap } from ${JSON.stringify(FACTORY)}
export default { meta: { name: "local" }, rules: { "no-manual-undefined-map": noManualUndefinedMap({ allowanceFor: () => ${options.allowance ?? 0} }) } }`,
	)
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			plugins: [],
			jsPlugins: [plugin],
			categories: { correctness: "off" },
			options: { reportUnusedDisableDirectives: "deny" },
			rules: { "local/no-manual-undefined-map": "error" },
		}),
	)
	const file = join(dir, options.tsx === true ? "program.tsx" : "program.ts")
	const probed = options.allowance === undefined
	const program = probed ? `${source}\n${PROBE}\n` : source
	writeFileSync(file, program)
	const lint = () => {
		const result = spawnSync(OXLINT, ["-c", config, "--format", "unix", file], { encoding: "utf8" })
		return result.stdout.split("\n").filter((line) => line.startsWith(file))
	}
	const lineOf = (report: string) => Number(report.slice(file.length + 1).split(":")[0])
	const before = lint()
	const probeLine = program.split("\n").length - 1
	if (probed && !before.some((report) => lineOf(report) === probeLine))
		throw new Error(`the rule did not reach the end of the program:\n${before.join("\n")}`)
	// Nested sites overlap, so a fix takes one pass per level.
	if (options.fix === true)
		for (const _ of [1, 2, 3]) spawnSync(OXLINT, ["-c", config, "--fix", file], { encoding: "utf8" })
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
			]),
		).toEqual([])
	})

	test("a method call or a write on the checked value passes", () => {
		expect(
			flagged([
				`declare const api: { load?: (id: string) => number; count?: number; tag?: (s: TemplateStringsArray) => string }`,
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
			]),
		).toEqual([])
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
	test("spreads become UndefinedOr.map and join the effect import, once", () => {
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
		expect(output.split("\n")[0]).toBe(`import { Effect, UndefinedOr } from "effect"`)
		expect(output).toContain(`...(UndefinedOr.map(params.service, (service) => ({ service }))),`)
		expect(output).toContain(`...(UndefinedOr.map(params.env, (env) => ({ environment: env }))),`)
		expect(output).toContain(`...(UndefinedOr.map(x, (x) => ({ x }))),`)
		expect(output).toContain(`...(UndefinedOr.map(params.pre?.on, (on) => ({ on }))),`)
		expect(output).toContain(`Effect.succeed(UndefinedOr.map(x, (x) => f(x)))`)
		expect(output).toContain(PROBE_FIXED)
	})

	test("a new import goes after the last import and after a directive", () => {
		const afterImports = fixed([
			`// @ts-expect-error the comment stays on this import`,
			`import type { Option } from "effect"`,
			`import { join } from "node:path"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : join(x)`,
		]).output.split("\n")
		expect(afterImports.slice(0, 4)).toEqual([
			`// @ts-expect-error the comment stays on this import`,
			`import type { Option } from "effect"`,
			`import { join } from "node:path"`,
			`import { UndefinedOr } from "effect"`,
		])
		const afterDirective = fixed([
			`"use client"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(afterDirective.output.split("\n").slice(0, 2)).toEqual([
			`"use client"`,
			`import { UndefinedOr } from "effect"`,
		])
		const bare = fixed([PRELUDE, `export const a = x === undefined ? undefined : f(x)`]).output
		expect(bare.split("\n")[0]).toBe(`import { UndefinedOr } from "effect"`)
		expect(bare.match(/UndefinedOr \}/g)).toHaveLength(1)
	})

	test("a file where UndefinedOr already means something else is reported, not rewritten", () => {
		for (const taken of [
			`import type { UndefinedOr } from "effect"`,
			`import { UndefinedOr } from "./helpers"`,
			`const UndefinedOr = { map: () => 1 }`,
		]) {
			const { output, reports } = fixed([
				taken,
				PRELUDE,
				`export const a = x === undefined ? undefined : f(x)`,
			])
			expect(reports).toHaveLength(1)
			expect(output).toContain(`export const a = x === undefined ? undefined : f(x)`)
		}
		const namespace = fixed([
			`import * as UndefinedOr from "effect/UndefinedOr"`,
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
		])
		expect(namespace.output.match(/^import /gm)).toHaveLength(1)
		expect(namespace.output).toContain(`export const a = UndefinedOr.map(x, (x) => f(x))`)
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
		expect(output).toContain(`UndefinedOr.map(params.env, (value) => value + env)`)
		expect(output).toContain(`UndefinedOr.map(params["env"], (value) => f(value))`)
		expect(output).toContain(`UndefinedOr.map(params.default, (value) => f(value))`)
		expect(output).toContain(
			`UndefinedOr.map(params.service, (value) => JSON.parse(value) as typeof service)`,
		)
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
		expect(output).toContain(`UndefinedOr.map(slots.Icon, (value) => <Icon render={value} />)`)
	})

	test("a branch that would read as a block or as two arguments is parenthesised", () => {
		const { output } = fixed([
			PRELUDE,
			`export const a = x === undefined ? undefined : ({ kind: "a", x } as const)`,
			`export const b = x === undefined ? undefined : (f(x), x.length)`,
			`export const c = x === undefined ? undefined : { x }.x`,
		])
		expect(output).toContain(`UndefinedOr.map(x, (x) => ({ kind: "a", x } as const))`)
		expect(output).toContain(`UndefinedOr.map(x, (x) => (f(x), x.length))`)
		expect(output).toContain(`UndefinedOr.map(x, (x) => ({ x }.x))`)
	})

	test("nested sites convert level by level", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`export const a = x === undefined ? undefined : { ...(params.env === undefined ? undefined : { env: params.env }), x }`,
		])
		expect(reports).toEqual([])
		expect(output).toContain(
			`UndefinedOr.map(x, (x) => ({ ...(UndefinedOr.map(params.env, (env) => ({ env }))), x }))`,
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
		expect(output).toContain(`// parsed later`)
		expect(output).toContain(`/* raw */`)
		expect(output.split("\n")[0]).toBe(`import { UndefinedOr } from "effect"`)
		expect(output).toContain(`export const c = UndefinedOr.map(x, (x) => f(x))`)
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
		expect(output.split("\n")[0]).toBe(`import { UndefinedOr } from "effect"`)
		expect(output).toContain(`export const c = UndefinedOr.map(x, (x) => f(x))`)
	})
})

describe("no-manual-undefined-map: allowances", () => {
	const two = [
		PRELUDE,
		`export const a = x === undefined ? undefined : f(x)`,
		`export const b = { ...(x !== undefined && { x }) }`,
	]

	test("a file at or under its allowance passes; over it, every site is reported with the count", () => {
		expect(run(two.join("\n"), { allowance: 2 }).reports).toEqual([])
		expect(run(two.join("\n"), { allowance: 3 }).reports).toEqual([])
		const { reports } = run([...two, `export const c = x === undefined ? undefined : f(x)`].join("\n"), {
			allowance: 2,
		})
		expect(reports).toHaveLength(3)
		expect(reports[0]).toContain("may keep 2 of these")
		expect(reports[0]).toContain("now has 3")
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
