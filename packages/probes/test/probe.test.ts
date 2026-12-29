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
