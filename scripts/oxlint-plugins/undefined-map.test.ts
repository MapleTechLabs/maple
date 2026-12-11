import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted files through the published plugin, and through the factory for allowances.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")
const FACTORY = join(ROOT, "lib/oxlint-config/plugins/undefined-map.mjs")
const PRELUDE = [
	`declare const params: { service?: string; env?: string; pre?: { on?: boolean; other: string } }`,
	`declare const x: string | undefined`,
	`declare const f: (value: string) => number`,
].join("\n")

const run = (source: string, options: { readonly fix?: boolean; readonly allowance?: number } = {}) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple-undefined-map-")))
	const plugin = join(dir, "plugin.mjs")
	writeFileSync(
		plugin,
		`import { noManualUndefinedMap } from ${JSON.stringify(FACTORY)}
export default { meta: { name: "local" }, rules: { rule: noManualUndefinedMap({ allowanceFor: () => ${options.allowance ?? 0} }) } }`,
	)
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({ plugins: [], jsPlugins: [plugin], rules: { "local/rule": "error" } }),
	)
	const file = join(dir, "program.ts")
	writeFileSync(file, source)
	const lint = () => spawnSync(OXLINT, ["-c", config, "--format", "unix", file], { encoding: "utf8" })
	// Nested sites overlap, so a fix takes one pass per level.
	if (options.fix === true)
		for (const _ of [1, 2, 3]) spawnSync(OXLINT, ["-c", config, "--fix", file], { encoding: "utf8" })
	const reports = lint()
		.stdout.split("\n")
		.filter((line) => line.includes("local(rule)"))
	const output = readFileSync(file, "utf8")
	rmSync(dir, { recursive: true, force: true })
	return { reports, output, lines: reports.map((line) => Number(/program\.ts:(\d+):/.exec(line)?.[1])) }
}

/** The 1-based lines of `body` (after the prelude) the rule reports. */
const flagged = (body: ReadonlyArray<string>) =>
	run([PRELUDE, ...body].join("\n")).lines.map((line) => line - PRELUDE.split("\n").length)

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

	test("the value form", () => {
		expect(
			flagged([
				`export const a = x === undefined ? undefined : f(x)`,
				`export const b = [params.env !== undefined ? params.env.length : undefined]`,
			]),
		).toEqual([1, 2])
	})

	test("a branch that is a condition, not a map, passes", () => {
		expect(
			flagged([
				`export const a = x === undefined ? undefined : 5`,
				`export const b = { ...(x === undefined ? undefined : { on: true }) }`,
				`export const c = x === undefined ? undefined : x`,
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
				// A method call keeps its `this` only on the member; a write needs the original binding.
				`declare const api: { load?: (id: string) => number; count?: number }`,
				`export const m = api.load === undefined ? undefined : api.load("a")`,
				`export const w = api.count === undefined ? undefined : (api.count += 1)`,
				// `params` here is the callback's, not the checked one.
				`export const e = params.env === undefined ? undefined : [params].map((params) => params.env)`,
			]),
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
	const fixed = (body: ReadonlyArray<string>) => run(body.join("\n"), { fix: true })

	test("spreads become UndefinedOr.map and join the effect import", () => {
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
		expect(output).toContain(`import { Effect, UndefinedOr } from "effect"`)
		expect(output).toContain(`...(UndefinedOr.map(params.service, (service) => ({ service }))),`)
		expect(output).toContain(`...(UndefinedOr.map(params.env, (env) => ({ environment: env }))),`)
		expect(output).toContain(`...(UndefinedOr.map(x, (x) => ({ x }))),`)
		expect(output).toContain(`...(UndefinedOr.map(params.pre?.on, (on) => ({ on }))),`)
		expect(output).toContain(`Effect.succeed(UndefinedOr.map(x, (x) => f(x)))`)
	})

	test("a file with no effect import gets one, once", () => {
		const { output } = fixed([
			PRELUDE,
			`export const a = x === undefined ? undefined : f(x)`,
			`export const b = params.env === undefined ? undefined : f(params.env)`,
		])
		expect(output.split("\n")[0]).toBe(`import { UndefinedOr } from "effect"`)
		expect(output.match(/import \{ UndefinedOr \}/g)).toHaveLength(1)
		expect(output).toContain(`export const b = UndefinedOr.map(params.env, (env) => f(env))`)
	})

	test("the parameter never captures a name the branch already reads", () => {
		const { output } = fixed([
			PRELUDE,
			`declare const env: string`,
			`export const a = params.env === undefined ? undefined : params.env + env`,
			`export const b = params["env"] === undefined ? undefined : f(params["env"])`,
		])
		expect(output).toContain(`UndefinedOr.map(params.env, (value) => value + env)`)
		expect(output).toContain(`UndefinedOr.map(params["env"], (value) => f(value))`)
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

	test("a comment the rewrite would drop is left for a person", () => {
		const { output, reports } = fixed([
			PRELUDE,
			`export const a = x === undefined`,
			`	? undefined`,
			`	: // parsed later`,
			`		f(x)`,
		])
		expect(reports).toHaveLength(1)
		expect(output).toContain(`// parsed later`)
	})
})

describe("no-manual-undefined-map: allowances", () => {
	const two = [
		PRELUDE,
		`export const a = x === undefined ? undefined : f(x)`,
		`export const b = { ...(x !== undefined && { x }) }`,
	]

	test("a file at or under its allowance passes", () => {
		expect(run(two.join("\n"), { allowance: 2 }).reports).toEqual([])
		expect(run(two.join("\n"), { allowance: 3 }).reports).toEqual([])
	})

	test("a file over its allowance reports every site and says how many it may keep", () => {
		const { reports } = run([...two, `export const c = x === undefined ? undefined : f(x)`].join("\n"), {
			allowance: 2,
		})
		expect(reports).toHaveLength(3)
		expect(reports[0]).toContain("may keep 2 of these")
		expect(reports[0]).toContain("now has 3")
	})
})
