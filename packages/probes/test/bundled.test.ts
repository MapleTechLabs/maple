import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { effectProbes } from "../src/bun.ts"
import { captureBundledEffect, bundledTargets } from "../src/bundle-hook.ts"
import { bundledEffectProbes } from "../src/bundled.ts"
import { hooks } from "../src/runtime.ts"
import { instrumentBundledEffects } from "../src/effect-transform.ts"

const run = promisify(execFile)
const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const module = new URL("./effect-app.ts", import.meta.url)

it.each([
	["bun", "bun"],
	["node", process.execPath],
] as const)("captures from a minified %s bundle as it does from source", async (target, runtime) => {
	const dir = mkdtempSync(join(tmpdir(), "maple-bundled-"))
	try {
		await run("bun", [path("./bundle-build.ts"), dir, target], { timeout: 20_000 })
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

it("starts a module that an import cycle calls before it has loaded", async () => {
	const dir = mkdtempSync(join(tmpdir(), "maple-cycle-"))
	try {
		await run("bun", [path("./bundle-cycle.ts"), dir, "./cycle-entry.ts"], { timeout: 20_000 })
		await expect(run("bun", [join(dir, "cycle-entry.js")])).resolves.toMatchObject({ stderr: "" })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("fails the build when a selected module is not part of the bundle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "maple-missing-"))
	try {
		await expect(
			run("bun", [path("./bundle-cycle.ts"), dir, "./cycle-entry.ts", "./effect-app.ts"], {
				timeout: 20_000,
			}),
		).rejects.toThrow("Probe targets are not part of this bundle")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

const activation = (target: string, revision = 1) => ({
	revision,
	target,
	span_name: target,
	parameter: "plan",
	maxEvents: 5,
	// The runtime shortens this to ten minutes.
	expiresAt: Number.MAX_SAFE_INTEGER,
})
const slotOf = (target: string) => bundledTargets.get(target)?.slot ?? -1

it("arms only the slot of the requested target", () => {
	captureBundledEffect("Slots.first", ["plan"], [0])
	captureBundledEffect("Slots.second", ["plan"], [0])
	const probes = bundledEffectProbes({ allowValue: () => true })
	expect(probes.apply(activation("Slots.second"))).toBe("active")
	expect(hooks[slotOf("Slots.first")]).toBeUndefined()
	expect(hooks[slotOf("Slots.second")]).toBeDefined()
	probes.close()
	expect(hooks[slotOf("Slots.second")]).toBeUndefined()
})

it("leaves a capture that another runtime armed", () => {
	captureBundledEffect("Shared.slot", ["plan"], [0])
	const first = bundledEffectProbes({ allowValue: () => true })
	const second = bundledEffectProbes({ allowValue: () => true })
	first.apply(activation("Shared.slot"))
	second.apply(activation("Shared.slot"))
	first.close()
	expect(hooks[slotOf("Shared.slot")]).toBeDefined()
	second.close()
	expect(hooks[slotOf("Shared.slot")]).toBeUndefined()
})

it("arms a target whose module loads after the poll that asked for it", () => {
	const probes = bundledEffectProbes({ allowValue: () => true })
	const snapshot = activation("Lazy.load")
	expect(probes.apply(snapshot)).toBe("unavailable")
	expect(probes.apply(snapshot)).toBe("stale")
	captureBundledEffect("Lazy.load", ["plan"], [0])
	expect(probes.apply(snapshot)).toBe("active")
	expect(probes.apply(snapshot)).toBe("stale")
	probes.close()
})

it("never captures a second function that reuses a name with other parameters", () => {
	captureBundledEffect("Reused.name", ["plan"], [0])
	const body = Effect.succeed("order")
	expect(captureBundledEffect("Reused.name", ["orderId"], [1])(body, "pro", "order-1")).toBe(body)
	expect(bundledTargets.get("Reused.name")?.parameters).toEqual(["plan"])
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
