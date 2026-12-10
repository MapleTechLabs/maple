import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
