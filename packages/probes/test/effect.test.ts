import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Effect, Layer, Logger } from "effect"
import { expect, it, vi } from "vitest"
import { installEffectProbes } from "../src/effect.ts"
import * as polling from "../src/poll.ts"
import { effectFunctions, instrumentEffects } from "../src/effect-transform.ts"

const module = new URL("./effect-app.ts", import.meta.url)
const site = { name: "Pricing.quote", parameters: ["plan"], slot: 2 }
const named = 'Effect.fn("Pricing.quote")(function* (plan: string) { return plan })'
const fromEffect = 'import { Effect } from "effect";'

it.each([
	`import { Effect } from "unrelated"; ${named}`,
	`import type { Effect } from "effect"; ${named}`,
	`${fromEffect} function shadow({ Effect }) { return ${named} }`,
	`${fromEffect} ${named}; eval("x")`,
	`${fromEffect} ${named.replace('"Pricing.quote"', "operation")}`,
	`${fromEffect} ${named.replace("plan: string", "{plan}")}`,
	`${fromEffect} ${named.replace("plan: string", "plan = 'free'")}`,
	`${fromEffect} ${named.replace("plan: string", "...plan")}`,
	`${fromEffect} ${named.replace("plan: string", "renamed")}`,
	`${fromEffect} ${named}; ${named}`,
])("does not bind an unsafe or ambiguous call in %s", (source) => {
	expect(instrumentEffects("payments.ts", source, [site])).toBeUndefined()
})

it("discovers typed nested Effect functions and preserves the runtime argument positions", () => {
	const source = `import * as Effect from "effect/Effect"
	const make = () => Effect.fn("Pricing.quote")(function* (this: string, id: number, plan: string): Effect.fn.Return<string> {
		const x: Effect.Effect<string> = Effect.succeed(plan)
		return yield* x
	}, Effect.orDie)`
	expect(effectFunctions("a.ts", source)?.functions[0]?.parameters).toEqual(["id", "plan"])
	expect(instrumentEffects("a.ts", source, [site])?.source).toContain("__mapleHooks(2,[1]), Effect.orDie")
})

it("detects aliases and keeps generated imports distinct from user bindings", () => {
	const source =
		'import {Effect as E} from "effect"; const __mapleHooks = 42; E.fn("Pricing.quote")((plan) => E.succeed(plan))'
	expect(instrumentEffects("a.ts", source, [site])?.source).toContain("__maple_Hooks(2,[0])")
})

it("requires a positive local decision and filters sensitive names before approval", () => {
	const allow = vi.fn(() => false)
	const probes = installEffectProbes({ allowValue: () => false, modules: [module], allow })
	try {
		expect(probes.manifest().targets).toEqual([])
		expect(allow).not.toHaveBeenCalledWith({ spanName: "Payment.charge", parameter: "apiKey" })
		expect(allow).toHaveBeenCalledWith({ spanName: "Payment.charge", parameter: "provider" })
	} finally {
		probes.close()
	}
})

it("does not advertise Effect targets without a value policy", () => {
	// @ts-expect-error Exercise a JavaScript preload written before allowValue was required.
	const probes = installEffectProbes({ modules: [module], allow: () => true })
	try {
		expect(probes.manifest().targets).toEqual([])
	} finally {
		probes.close()
	}
})

it("refuses ambiguous span names across the module list", () => {
	expect(() =>
		installEffectProbes({ allowValue: () => false, modules: [module, module], allow: () => true }),
	).toThrow("Ambiguous Effect probe span")
})

it.each([
	[{ apiUrl: "invalid-private-url" }, "Invalid probe API URL"],
	[{ apiUrl: "http://example.test/?private" }, "Probe polling requires HTTPS outside loopback"],
	[{ apiKey: " " }, "Missing probe API key"],
	[{ service: "" }, "Missing probe service"],
	[{ environment: " " }, "Missing probe environment"],
] as const)("logs a safe polling configuration warning for %j", async (invalid, reason) => {
	const probes = installEffectProbes({
		modules: [module],
		allow: ({ spanName, parameter }) => spanName === "Pricing.quote" && parameter === "plan",
		allowValue: ({ value }) => value === "free",
	})
	expect(probes.manifest().targets).toEqual([
		{ target: "Pricing.quote", span_name: "Pricing.quote", parameters: ["plan"], bound: false },
	])
	const warning = Promise.withResolvers<unknown>()
	const logger = Logger.layer([
		Logger.make(({ message, logLevel }) => {
			if (logLevel === "Warn") warning.resolve(message)
		}),
	])
	const source = {
		apiUrl: "https://example.test",
		apiKey: "private-key",
		service: "checkout",
		environment: "local",
		...invalid,
	}
	const message = await Effect.runPromise(
		Effect.promise(() => warning.promise).pipe(
			Effect.provide(Layer.provide(probes.layer(source), logger)),
			Effect.timeout("2 seconds"),
		),
	)
	expect(message).toEqual(["Maple Effect probe polling stopped", reason])
	expect(probes.apply({ target: null, revision: 1 })).toBe("invalid")
})

it("logs a repeated report failure once, although normal polls come between", async () => {
	const probes = installEffectProbes({ allowValue: () => false, modules: [module], allow: () => true })
	const polls = ["active", "report-forbidden", "stale", "report-forbidden", "offline"] as const
	const messages: unknown[] = []
	const done = Promise.withResolvers<void>()
	const logger = Logger.layer([
		Logger.make(({ message }) => {
			messages.push(message)
			if (Array.isArray(message) && message[1] === "offline") done.resolve()
		}),
	])
	const spy = vi.spyOn(polling, "poll").mockImplementation(async function* () {
		yield* polls
	})
	const source = { apiUrl: "http://localhost", apiKey: "test", service: "checkout", environment: "local" }
	try {
		await Effect.runPromise(
			Effect.promise(() => done.promise).pipe(
				Effect.provide(Layer.provide(probes.layer(source), logger)),
				Effect.timeout("2 seconds"),
			),
		)
	} finally {
		spy.mockRestore()
	}
	expect(messages).toEqual([
		["Maple Effect probes", "report-forbidden"],
		["Maple Effect probes", "offline"],
	])
})

it("aborts pending HTTP requests and disarms the controller on scope release", async () => {
	const probes = installEffectProbes({
		allowValue: () => false,
		modules: [module],
		allow: ({ parameter }) => parameter === "plan",
	})
	const started = Promise.withResolvers<AbortSignal>()
	const pending = vi.spyOn(globalThis, "fetch").mockImplementation(
		(_input, init) =>
			new Promise((_resolve, reject) => {
				const signal = init?.signal
				if (!signal) throw new Error("Missing signal")
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				started.resolve(signal)
			}),
	)
	try {
		const signal = await Effect.runPromise(
			Effect.promise(() => started.promise).pipe(
				Effect.provide(
					probes.layer({
						apiUrl: "http://localhost",
						apiKey: "test",
						service: "checkout",
						environment: "local",
					}),
				),
			),
		)
		expect(signal.aborted).toBe(true)
		expect(probes.apply({ target: null, revision: 1 })).toBe("invalid")
	} finally {
		probes.close()
		pending.mockRestore()
	}
})

it.each([
	[process.execPath, "--import"],
	["bun", "--preload"],
] as const)(
	"captures only approved values at execution, failure and interruption on %s",
	async (runtime, flag) => {
		const entry = fileURLToPath(new URL("./effect-run.ts", import.meta.url))
		const preload = fileURLToPath(new URL("./effect-register.ts", import.meta.url))
		await expect(
			promisify(execFile)(runtime, [flag, preload, entry], { timeout: 10000 }),
		).resolves.toMatchObject({ stdout: "" })
	},
)
