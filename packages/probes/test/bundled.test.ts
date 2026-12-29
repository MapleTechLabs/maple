import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { effectProbes } from "../src/bun.ts"
import { captureBundledEffect, bundledTargets } from "../src/bundle-hook.ts"
import { instrumentBundledEffects } from "../src/effect-transform.ts"

const run = promisify(execFile)
const module = new URL("./effect-app.ts", import.meta.url)

it.each([
	["bun", "bun"],
	["node", process.execPath],
] as const)("captures from a minified %s bundle as it does from source", async (target, runtime) => {
	const dir = mkdtempSync(join(tmpdir(), "maple-bundled-"))
	try {
		const build = fileURLToPath(new URL("./bundle-build.ts", import.meta.url))
		await run("bun", [build, dir, target], { timeout: 20_000 })
		const bundle = join(dir, "effect-run.js")
		// The parser is a build dependency and has no place in a deployed bundle.
		expect(readFileSync(bundle, "utf8")).not.toMatch(/oxc|parseSync|magic-string/i)
		await expect(run(runtime, [bundle], { cwd: dir, timeout: 10_000 })).resolves.toMatchObject({
			stdout: "",
			stderr: "",
		})
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("registers a target when its module loads, before the function is created", () => {
	const source = `import { Effect } from "effect"
export const make = () => Effect.fn("Pricing.quote")(function* (id: number, plan: string) { return plan })`
	const result = instrumentBundledEffects("a.ts", source, [{ name: "Pricing.quote", parameters: ["plan"] }])
	expect(result?.source.match(/__mapleHooks\("Pricing.quote",\["plan"\],\[1\]\)/g)).toHaveLength(2)
	expect(result?.source).toMatch(/\n__mapleHooks\("Pricing.quote",\["plan"\],\[1\]\);\n$/)
})

it("keeps one slot for a function that is created more than once", () => {
	captureBundledEffect("Repeated.make", ["plan"], [0])
	const slot = bundledTargets.get("Repeated.make")?.slot
	captureBundledEffect("Repeated.make", ["plan"], [0])
	expect(bundledTargets.get("Repeated.make")?.slot).toBe(slot)
	bundledTargets.delete("Repeated.make")
})

it("fails the build when the selection matches nothing or includes only sensitive names", () => {
	expect(() => effectProbes({ modules: [module], allow: () => false })).toThrow("No Effect probe target")
	expect(() =>
		effectProbes({ modules: [module], allow: ({ parameter }) => parameter === "apiKey" }),
	).toThrow("No Effect probe target")
})
