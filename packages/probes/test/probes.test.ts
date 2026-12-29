import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { context, trace } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { afterEach, expect, it, vi } from "vitest"
import { installProbes, type Target } from "../src/index.ts"
import { controller, hooks } from "../src/runtime.ts"
import { instrument } from "../src/transform.ts"

const runtimes = [
	{ name: "Node", executable: process.execPath, preload: "--import" },
	{ name: "Bun", executable: "bun", preload: "--preload" },
]
it.each(runtimes)(
	"activates and stops a probe over HTTP on $name with a real OTel span",
	async ({ executable }) => {
		const entry = fileURLToPath(new URL("../demo/run.ts", import.meta.url))
		const { stdout } = await promisify(execFile)(executable, [entry])
		const rows: unknown[] = []
		for (const line of stdout.trim().split("\n")) rows.push(JSON.parse(line))
		expect(rows).toEqual([
			{ phase: "before", traceId: expect.stringMatching(/^[a-f0-9]{32}$/), events: [] },
			{
				phase: "active",
				traceId: expect.stringMatching(/^[a-f0-9]{32}$/),
				events: [
					expect.objectContaining({
						name: "maple.probe",
						attributes: {
							"maple.probe.target": "checkout.charge",
							"maple.probe.revision": 1,
							"maple.probe.duration_ms": expect.any(Number),
							"maple.probe.arg.provider": "stripe",
						},
					}),
				],
			},
			{ phase: "stopped", traceId: expect.stringMatching(/^[a-f0-9]{32}$/), events: [] },
		])
	},
)

const site = { name: "charge", parameters: ["provider"], slot: 0 }
const target: Target = { ...site, id: "checkout.charge", module: new URL("./checkout.ts", import.meta.url) }

it("keeps an older JavaScript preload without a value policy disarmed", () => {
	// @ts-expect-error The current TypeScript API requires a value policy.
	const probes = installProbes([target])
	try {
		expect(probes.manifest().targets).toEqual([])
		expect(
			probes.apply({
				target: target.id,
				revision: 1,
				parameter: "provider",
				maxEvents: 1,
				expiresAt: Date.now() + 10000,
			}),
		).toBe("unavailable")
	} finally {
		probes.close()
	}
})

it("warns once for parser diagnostics without logging the rejected source or ordinary skips", () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
	try {
		expect(instrument("skip.ts", "function unrelated() {}", [site])).toBeUndefined()
		expect(warn).not.toHaveBeenCalled()
		for (let i = 0; i < 2; i++)
			expect(instrument("broken.ts", "function charge(privateText) {", [site])).toBeUndefined()
		expect(warn.mock.calls).toEqual([["Maple probe transform failed for", '"broken.ts"']])
	} finally {
		warn.mockRestore()
	}
})
const invalidTargets: Array<[string, Target[]]> = [
	["non-file module", [{ ...target, module: new URL("https://example.test/checkout.ts") }]],
	["invalid ID", [{ ...target, id: "-charge" }]],
	["oversize ID", [{ ...target, id: "x".repeat(129) }]],
	["blank span", [{ ...target, spanName: "  " }]],
	["oversize span", [{ ...target, spanName: "x".repeat(201) }]],
	["multiline span", [{ ...target, spanName: "checkout\ncharge" }]],
	["missing parameters", [{ ...target, parameters: [] }]],
	["too many parameters", [{ ...target, parameters: Array.from({ length: 33 }, (_, i) => "arg" + i) }]],
	["duplicate parameters", [{ ...target, parameters: ["provider", "provider"] }]],
	["invalid parameter", [{ ...target, parameters: ["provider-id"] }]],
	["oversize parameter", [{ ...target, parameters: ["p".repeat(129)] }]],
	["duplicate ID", [target, { ...target, name: "other" }]],
	["duplicate function", [target, { ...target, id: "checkout.other" }]],
]
it.each(invalidTargets)("rejects %s before reserving any hooks", (_, targets) => {
	const before = hooks.length
	expect(() => installProbes(targets, { allowValue: () => false })).toThrow(
		"Invalid or duplicate probe target",
	)
	expect(hooks).toHaveLength(before)
})

it("limits the number of local targets", () => {
	expect(() => installProbes(Array(129).fill(target), { allowValue: () => false })).toThrow("at most 128")
})

it("limits target and parameter pairs to what one report may hold", () => {
	const before = hooks.length
	const parameters = Array.from({ length: 32 }, (_, index) => `p${index}`)
	const targets = Array.from({ length: 9 }, (_, index) => ({
		...target,
		id: `checkout.${index}`,
		name: `charge${index}`,
		parameters,
	}))
	expect(() => installProbes(targets, { allowValue: () => false })).toThrow("at most 256")
	expect(hooks).toHaveLength(before)
	installProbes(targets.slice(1), { allowValue: () => false }).close()
})

it("keeps injected names out of source literals", () => {
	const source = 'function charge(provider) { return "typeof __mapleHooks" }'
	expect(instrument("payment.js", source, [site])?.source).toContain("const __maple_End=__maple_Hooks[0]")
})

it("excludes the TypeScript receiver but keeps real parameters eligible", () => {
	const source = "function charge(this: string, provider: string) { return provider }"
	expect(instrument("payment.ts", source, [{ ...site, parameters: ["this"] }])).toBeUndefined()
	expect(instrument("payment.ts", source, [site])?.source).toContain("?.(provider)")
})

it("avoids escaped parameter and var bindings when injecting hooks", () => {
	const source = String.raw`function charge(provider, __m\u0061pleHooks) { var __m\u0061ple_End; return provider }`
	expect(instrument("payment.js", source, [site])?.source).toContain("const __maple__End=__maple__Hooks[0]")
})

it.each([
	'function charge(provider) { return eval("typeof " + provider) }',
	"function charge(provider) {} function sibling(name) { return eval(name) }",
	'function charge(provider) { return eval("typeof __mapleHooks") }',
	"function* charge(provider) { yield provider }",
	"function charge({provider}) { return provider }",
	"function charge(renamed) {}",
	"function charge(provider) { 'use strict'; return 1 }",
	"function charge(provider) { function inner() {} }",
	"const charge = (provider) => provider",
])("skips an unsupported site in %s", (source) => {
	expect(instrument("payment.ts", source, [site])).toBeUndefined()
})

function harness(spanName?: string, parameter = "provider") {
	const runtime = controller(
		new Map([["charge", { ...site, parameters: [parameter], ...(spanName ? { spanName } : undefined) }]]),
		new Set([0]),
		{ allowValue: () => true },
	)
	const snapshot = {
		target: "charge",
		revision: 1,
		parameter,
		expiresAt: Date.now() + 1000,
		maxEvents: 1,
	}
	const exporter = new InMemorySpanExporter()
	const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
	const tracer = provider.getTracer("test")
	const span = tracer.startSpan("checkout")
	const enter = (value: string | number | { readonly value: void }) =>
		context.with(trace.setSpan(context.active(), span), () => hooks[0]?.(value))
	async function finish() {
		span.end()
		await provider.forceFlush()
		const events = exporter.getFinishedSpans()[0]?.events
		await provider.shutdown()
		return events
	}
	return { runtime, snapshot, enter, finish }
}

afterEach(() => {
	context.disable()
	vi.useRealTimers()
})

it("requires the local mapping and the active span to match the approved operation", async () => {
	const { runtime, snapshot, enter, finish } = harness("payments.charge")
	expect(runtime.apply({ ...snapshot, span_name: "checkout" })).toBe("unavailable")
	expect(enter("unapproved")).toBeUndefined()
	expect(runtime.apply({ ...snapshot, revision: 2, span_name: "payments.charge" })).toBe("active")
	expect(enter("wrong span")).toBeUndefined()
	expect(await finish()).toEqual([])
	runtime.close()
})

it("admits only bounded primitive values on recording spans and does not reset a budget on replay", async () => {
	const { runtime, snapshot, enter, finish } = harness()
	expect(runtime.apply(snapshot)).toBe("active")
	expect(hooks[0]?.("no context")).toBeUndefined()
	expect(
		enter({
			get value() {
				throw new Error("never read objects")
			},
		}),
	).toBeUndefined()
	expect(enter("x".repeat(129))).toBeUndefined()
	expect(enter(Infinity)).toBeUndefined()
	const first = enter("visa")
	expect(runtime.apply(snapshot)).toBe("stale")
	expect(enter("extra")).toBeUndefined()
	first?.()
	expect(await finish()).toHaveLength(1)
	runtime.close()
})

it("stops pending calls and rejects delayed updates", async () => {
	const { runtime, snapshot, enter, finish } = harness()
	runtime.apply(snapshot)
	const pending = enter("visa")
	expect(pending).toBeDefined()
	expect(runtime.apply({ revision: 2, target: null })).toBe("stopped")
	expect(runtime.apply(snapshot)).toBe("stale")
	expect(enter("visa")).toBeUndefined()
	pending?.()
	expect(await finish()).toEqual([])
	runtime.close()
})

it("disarms an active hook and discards an in-flight event on close", async () => {
	const { runtime, snapshot, enter, finish } = harness()
	expect(runtime.apply({ ...snapshot, maxEvents: 2 })).toBe("active")
	const pending = enter("visa")
	expect(pending).toBeDefined()
	expect(hooks[0]).toBeDefined()
	runtime.close()
	expect(hooks[0]).toBeUndefined()
	pending?.()
	expect(enter("mastercard")).toBeUndefined()
	expect(await finish()).toEqual([])
})

it("skips a non-recording span without consuming the event budget", async () => {
	const { runtime, snapshot, enter, finish } = harness()
	expect(runtime.apply(snapshot)).toBe("active")
	const sampledOut = trace.wrapSpanContext({
		traceId: "1".repeat(32),
		spanId: "2".repeat(16),
		traceFlags: 0,
	})
	const addEvent = vi.spyOn(sampledOut, "addEvent")
	const pending = context.with(trace.setSpan(context.active(), sampledOut), () => hooks[0]?.("skipped"))
	expect(pending).toBeUndefined()
	expect(addEvent).not.toHaveBeenCalled()
	enter("visa")?.()
	expect(await finish()).toHaveLength(1)
	runtime.close()
})

it("checks expiry even when the timer has not run", async () => {
	vi.useFakeTimers({ toFake: ["Date"] })
	const { runtime, snapshot, enter, finish } = harness()
	runtime.apply({ ...snapshot, maxEvents: 2 })
	const pending = enter("visa")
	expect(pending).toBeDefined()
	vi.setSystemTime(snapshot.expiresAt)
	pending?.()
	expect(enter("visa")).toBeUndefined()
	expect(await finish()).toEqual([])
	runtime.close()
})

it.each([600_001, 900_000])("caps a skewed %i ms lifetime at ten minutes even on replay", async (ms) => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
	const { runtime, snapshot, enter, finish } = harness()
	const activation = { ...snapshot, expiresAt: Date.now() + ms, maxEvents: 2 }
	expect(runtime.apply(activation)).toBe("active")
	vi.advanceTimersByTime(599_999)
	const pending = enter("visa")
	expect(pending).toBeDefined()
	expect(runtime.apply(activation)).toBe("stale")
	vi.advanceTimersByTime(1)
	expect(hooks[0]).toBeUndefined()
	pending?.()
	vi.useRealTimers()
	expect(await finish()).toEqual([])
	runtime.close()
})

it.each(["classNumber", "passNumber", "class_number", "pass$Number"])(
	"allows a safe %s argument",
	async (name) => {
		const { runtime, snapshot, enter, finish } = harness(undefined, name)
		expect(runtime.apply(snapshot)).toBe("active")
		enter(3)?.()
		expect(await finish()).toHaveLength(1)
		runtime.close()
	},
)

it.each([
	"email",
	"customerEmail",
	"token",
	"access_token",
	"API_KEY",
	"sessionId",
	"clientSecret",
	"password",
	"creditCardNumber",
	"phoneNumber",
	"ssnNumber",
	"ssnLast4",
	"customerSSNLast4",
	"customerSsn",
	"SSN4",
	"customer_SSN_last_4",
])("never arms an explicitly allowlisted %s parameter", async (name) => {
	const { runtime, snapshot, enter, finish } = harness(undefined, name)
	expect(runtime.apply(snapshot)).toBe("unavailable")
	expect(hooks[0]).toBeUndefined()
	expect(enter("private")).toBeUndefined()
	expect(await finish()).toEqual([])
	runtime.close()
})

it("rejects unknown parameters, invalid budgets, expired requests and activations after close", async () => {
	const { runtime, snapshot, finish } = harness()
	expect(runtime.apply({ ...snapshot, maxEvents: 101 })).toBe("invalid")
	expect(runtime.apply({ ...snapshot, expiresAt: Date.now() })).toBe("invalid")
	expect(runtime.apply({ ...snapshot, revision: 2, parameter: "password" })).toBe("unavailable")
	expect(hooks[0]).toBeUndefined()
	runtime.close()
	expect(runtime.apply({ ...snapshot, revision: 3 })).toBe("invalid")
	expect(await finish()).toEqual([])
})

it("leaves unbound and closed modules usable on Bun", async () => {
	const entry = fileURLToPath(new URL("./bun-loader.ts", import.meta.url))
	await expect(promisify(execFile)("bun", [entry])).resolves.toMatchObject({ stdout: "" })
})

it.each(runtimes)(
	"warns once per module and loads the original source after transform failures on $name",
	async ({ executable }) => {
		const entry = fileURLToPath(new URL("./loader-failure.ts", import.meta.url))
		const { stderr } = await promisify(execFile)(executable, [entry])
		expect(stderr.trim().split("\n")).toHaveLength(1)
		expect(stderr).toContain("Maple probe transform failed")
		expect(stderr).toContain("payments.mjs")
		expect(stderr).not.toContain("private source excerpt")
	},
)

it.each(runtimes)(
	"keeps overlapping requests separate and preserves returns and rejections on $name",
	async ({ executable, preload: flag }) => {
		const preload = new URL("../demo/register.ts", import.meta.url)
		const entry = fileURLToPath(new URL("./concurrent.ts", import.meta.url))
		const result = await promisify(execFile)(executable, [flag, fileURLToPath(preload), entry])
		expect(JSON.parse(result.stdout)).toEqual({ stripe: ["stripe"], offline: ["offline"], pending: [] })
	},
)

it.each(runtimes)(
	"moves a pending target to bound on import across symlinked installations and close on $name",
	async ({ executable }) => {
		const entry = fileURLToPath(new URL("./loader-lifecycle.ts", import.meta.url))
		await expect(promisify(execFile)(executable, [entry])).resolves.toMatchObject({ stdout: "" })
	},
)

it("keeps the previous reported revision but refuses replay after local expiry", async () => {
	const { runtime, snapshot, enter, finish } = harness()
	expect(runtime.apply(snapshot)).toBe("active")
	expect(runtime.apply({ ...snapshot, revision: 2, expiresAt: Date.now() - 1 })).toBe("invalid")
	expect(runtime.manifest().revision).toBe(1)
	expect(runtime.apply({ ...snapshot, revision: 2 })).toBe("stale")
	expect(enter("after")).toBeUndefined()
	runtime.close()
	expect(await finish()).toEqual([])
})
