import { afterEach, expect, it, vi } from "vitest"
import { createProbes, probe } from "../src/probe.ts"

afterEach(() => vi.unstubAllGlobals())

it("reads only the requested value during a capture", async () => {
	let snapshot = {}
	vi.stubGlobal("fetch", async () => Response.json({ service: "checkout", environment: "test", snapshot }))
	const events: unknown[] = []
	const probes = createProbes({
		apiKey: "key",
		service: "checkout",
		environment: "test",
		reportTargets: false,
		intervalMs: 0,
		activeSpan: () => ({ addEvent: (_name, attributes) => events.push(attributes) }),
	})
	const charge = () =>
		probe("checkout.getters", {
			provider: "stripe",
			get items() {
				throw new Error("Items are not loaded")
			},
		})
	const capture = (revision: number, parameter: string) => {
		snapshot = {
			revision,
			target: "checkout.getters",
			parameter,
			max_events: 10,
			expires_at_ms: Date.now() + 60_000,
		}
		return probes.refresh()
	}
	charge()
	await capture(1, "provider")
	charge()
	expect(events).toEqual([
		{
			"maple.probe.target": "checkout.getters",
			"maple.probe.revision": 1,
			"maple.probe.arg.provider": "stripe",
		},
	])
	await capture(2, "items")
	expect(charge).not.toThrow()
	expect(events).toHaveLength(1)
	probes.close()
})

it("reports no outage when closing aborts a check", async () => {
	vi.stubGlobal(
		"fetch",
		(_url: string, { signal }: RequestInit) =>
			new Promise((_resolve, reject) =>
				signal?.addEventListener("abort", () => reject(new Error("aborted"))),
			),
	)
	const problems: string[] = []
	const probes = createProbes({
		apiKey: "key",
		service: "checkout",
		environment: "test",
		onProblem: (problem) => problems.push(problem),
	})
	const check = probes.refresh()
	probes.close()
	await check
	expect(problems).toEqual([])
})

it("survives a problem handler that throws", async () => {
	vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
	const onProblem = vi.fn(() => {
		throw new Error("Logger failed")
	})
	const probes = createProbes({ apiKey: "key", service: "checkout", environment: "test", onProblem })
	await expect(probes.refresh()).resolves.toBeUndefined()
	expect(onProblem).toHaveBeenCalledOnce()
	probes.close()
})
