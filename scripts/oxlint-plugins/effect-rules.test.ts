import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Lints planted files through the real plugin with only the Effect convention rules on.
const ROOT = resolve(import.meta.dir, "../..")
const OXLINT = join(ROOT, "node_modules/.bin/oxlint")

const lint = (source: string): ReadonlyArray<string> => {
	const dir = mkdtempSync(join(tmpdir(), "maple-effect-rules-"))
	const config = join(dir, "oxlintrc.json")
	writeFileSync(
		config,
		JSON.stringify({
			jsPlugins: [join(ROOT, "scripts/oxlint-plugins/maple.mjs")],
			rules: {
				"maple/no-effect-or-die": "error",
				"maple/no-yield-in-loop": "error",
				"maple/no-throw-in-effect": "error",
				"maple/no-native-arithmetic": "error",
				"maple/no-native-date": "error",
				"maple/no-native-math": "error",
				"maple/ch-row-number": "error",
			},
		}),
	)
	writeFileSync(join(dir, "program.ts"), source)
	const run = spawnSync(OXLINT, ["-c", config, "--format", "unix", join(dir, "program.ts")], {
		encoding: "utf8",
	})
	rmSync(dir, { recursive: true, force: true })
	return run.stdout.split("\n").filter((line) => line.includes("maple("))
}

const rulesOf = (reports: ReadonlyArray<string>) =>
	reports.map((line) => /maple\(([a-z-]+)\)/.exec(line)?.[1])

describe("Effect clocks and arithmetic", () => {
	test("flags numeric operators, compound assignments and updates", () => {
		const source = [
			'import * as Num from "effect/Number"',
			"const nanos = (BigInt(ms) + 1n) * 1_000_000n",
			"const delta = end - start",
			"const ratio = a / b",
			"const rest = n % size",
			"total += count",
			"total *= 2",
			"index++",
			"--pending",
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(Array(9).fill("no-native-arithmetic"))
	})

	test("allows Effect helpers, negative literals, comparisons, bit shifts and string literals", () => {
		const source = [
			'import { Number as Num, BigInt as Big } from "effect"',
			"const delta = Num.subtract(end, start)",
			"const limit = Big.sum(start, duration)",
			"const valid = delta > -1 && limit !== 0n",
			"const mid = Num.sum(low, high) >>> 1",
			'let label = "count " + delta',
			'label += "ms"',
		].join("\n")
		expect(lint(source)).toEqual([])
	})

	test("allows native operations and constants unavailable in Effect", () => {
		const source = [
			'import { Number as Num } from "effect"',
			"const { floor, ceil: up, abs } = Math",
			'const radius = globalThis.Math["sqrt"](Math.PI)',
			"const angle = window.Math.atan2(y, x)",
			"const hash = Math.imul(Math.trunc(radius), seed)",
			"const values = inputs.map(Math.sin)",
			"const limit = Num.max(floor(radius), up(abs(angle)))",
		].join("\n")
		expect(lint(source)).toEqual([])
	})

	test("reports Effect equivalents even through aliases and blocks unknown Math access", () => {
		const source = [
			'import { Effect } from "effect"',
			"const { floor, min: least, random: sample } = globalThis.Math",
			'const cap = Math["max"]',
			"const signs = inputs.map(Math.sign)",
			"const value = Math.round(input)",
			"const alias = Math",
			"const dynamic = window.Math[key]",
			"const { sqrt, ...rest } = Math",
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(Array(8).fill("no-native-math"))
	})

	test("recognizes global accesses and leaves shadowed names and monotonic clocks alone", () => {
		const source = [
			'import { Effect } from "effect"',
			'const ms = globalThis.Date["now"]()',
			"const { now: read } = Date",
			"const timestamp = new Date()",
			"const { min } = Math",
			"const rounded = window.Math.round(ms)",
			"const shadow = (Date, Math) => Math.round(Date.now())",
			"const custom = obj.Math.round(obj.Date.now())",
			"const start = performance.now()",
		].join("\n")
		expect(rulesOf(lint(source)).sort()).toEqual([
			"no-native-date",
			"no-native-date",
			"no-native-date",
			"no-native-math",
			"no-native-math",
		])
	})

	test("the CI config checks every Effect workspace helper and direct import", () => {
		// Run the actual CI configuration against an isolated fixture.
		const dir = mkdtempSync(join(tmpdir(), "maple-effect-lint-"))
		for (const name of ["node_modules", "lib", "scripts"]) {
			symlinkSync(join(ROOT, name), join(dir, name), "dir")
		}
		for (const name of [".oxlintrc.json", ".oxlintrc.effect.json"]) {
			copyFileSync(join(ROOT, name), join(dir, name))
		}
		const write = (file: string, text: string) => {
			mkdirSync(join(dir, file, ".."), { recursive: true })
			writeFileSync(join(dir, file), text)
		}
		write("tsconfig.json", JSON.stringify({ include: ["**/*.ts"] }))
		write("apps/api/package.json", JSON.stringify({ dependencies: { effect: "*" } }))
		write("packages/effect-sdk/package.json", JSON.stringify({ peerDependencies: { effect: "*" } }))
		write("packages/browser/package.json", JSON.stringify({ devDependencies: { effect: "*" } }))
		const source = "export const stamp = () => Math.round(Date.now()) + 1"
		for (const path of [
			"apps/api/src",
			"packages/effect-sdk/src",
			"packages/effect-sdk/bench",
			"packages/browser/src",
		]) {
			write(`${path}/stamp.ts`, source)
		}
		write("apps/api/src/increased.ts", "export const times = [Date.now(), Date.now()]")
		write("packages/effect-sdk/src/stamp.test.ts", source)
		write("check.ts", 'import { Effect } from "effect"\n' + source)
		const run = spawnSync(
			OXLINT,
			["-c", ".oxlintrc.effect.json", "--quiet", "--format", "unix", "apps", "packages", "check.ts"],
			{ cwd: dir, encoding: "utf8" },
		)
		rmSync(dir, { recursive: true, force: true })
		const reports = run.stdout.split("\n").filter((line) => line.includes("maple(no-native-"))
		const rules = (file: string) => rulesOf(reports.filter((line) => line.includes(`${file}:`))).sort()
		for (const file of ["apps/api/src/stamp.ts", "packages/effect-sdk/src/stamp.ts", "check.ts"]) {
			expect(rules(file)).toEqual(["no-native-arithmetic", "no-native-date", "no-native-math"])
		}
		expect(rules("apps/api/src/increased.ts")).toEqual(["no-native-date", "no-native-date"])
		expect(rules("packages/effect-sdk/src/stamp.test.ts")).toEqual(["no-native-date", "no-native-math"])
		expect(rules("packages/effect-sdk/bench/stamp.ts")).toEqual([])
		expect(rules("packages/browser/src/stamp.ts")).toEqual([])
	})
})

describe("no-effect-or-die", () => {
	test("orDie on Effect, Layer and Stream, call and value form, is flagged", () => {
		const source = [
			`const a = Effect.orDie(effect)`,
			`const b = effect.pipe(Effect.orDie)`,
			`const c = Effect.orDieWith(effect, (e) => e)`,
			`const d = layer.pipe(Layer.orDie)`,
			`const e = stream.pipe(Stream.orDie)`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(Array(5).fill("no-effect-or-die"))
	})

	test("Effect.die and an unrelated orDie member pass", () => {
		expect(lint(`const a = Effect.die(x)\nconst b = helpers.orDie(x)\n`)).toEqual([])
	})
})

describe("no-yield-in-loop", () => {
	test("yield* in a loop body inside Effect.gen and Effect.fn is flagged", () => {
		const source = [
			`const a = Effect.gen(function* () {`,
			`  for (const x of xs) yield* run(x)`,
			`})`,
			`const b = Effect.fn("b")(function* () {`,
			`  while (more()) { yield* step() }`,
			`})`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(["no-yield-in-loop", "no-yield-in-loop"])
	})

	test("a yield* in the loop header, a nested function and a plain generator pass", () => {
		const source = [
			`const a = Effect.gen(function* () {`,
			`  for (const x of yield* load()) use(x)`,
			`  for (const x of xs) Effect.runFork(Effect.gen(function* () { yield* run(x) }))`,
			`})`,
			`function* walk(nodes) { for (const n of nodes) yield* walk(n.children) }`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})

describe("no-throw-in-effect", () => {
	test("a throw in Effect.gen, Effect.fn, an Effect callback and an option callback is flagged", () => {
		const source = [
			`const a = Effect.gen(function* () { throw new Error("a") })`,
			`const b = Effect.fn("b")(function* () { throw new Error("b") })`,
			`const c = Effect.sync(() => { throw new Error("c") })`,
			`const d = effect.pipe(Effect.map((x) => { throw new Error("d") }))`,
			`const e = Effect.retry(effect, { while: () => { throw new Error("e") } })`,
		].join("\n")
		expect(rulesOf(lint(source))).toEqual(Array(5).fill("no-throw-in-effect"))
	})

	test("a throw inside Effect.try, tryPromise and plain code passes", () => {
		const source = [
			`const a = Effect.try({ try: () => { throw new Error("a") }, catch: (e) => e })`,
			`const b = Effect.tryPromise({ try: async () => { throw new Error("b") }, catch: (e) => e })`,
			`function parse(raw) { if (raw === "") throw new Error("empty") }`,
			`const c = Effect.gen(function* () { const f = () => { throw new Error("c") }; yield* f })`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})

describe("ch-row-number", () => {
	test("Schema.Number as a Struct field is flagged", () => {
		const source = `const row = Schema.Struct({ count: Schema.Number, name: Schema.String })`
		expect(rulesOf(lint(source))).toEqual(["ch-row-number"])
	})

	test("CHNumber fields, decode targets and union members pass", () => {
		const source = [
			`const row = Schema.Struct({ count: CH.CHNumber })`,
			`const a = Schema.String.pipe(Schema.decodeTo(Schema.Number, transform))`,
			`const b = Schema.Union([Schema.Number, Schema.String])`,
		].join("\n")
		expect(lint(source)).toEqual([])
	})
})
