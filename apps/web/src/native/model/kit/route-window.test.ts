import { describe, expect, test } from "vitest"
import { contextWindowStep, routeWindowStep, snapModeOf, type WindowFields } from "./route-window"

const step = (
	previous: WindowFields & { readonly metric?: string },
	next: WindowFields & { readonly metric?: string },
) =>
	routeWindowStep(previous, next, {
		resolve: () => "resolve",
		requestAll: (mode) => `request:${mode}`,
	})

describe("route window", () => {
	test("a URL change outside the window keeps it and requests in Load, even after a Reload", () => {
		expect(step({ timePreset: "1h", metric: "calls" }, { timePreset: "1h", metric: "errors" })).toBe(
			"request:Load",
		)
	})

	test("a moved window re-resolves, unsnapped once the page was reloaded", () => {
		expect(step({ timePreset: "1h" }, { timePreset: "6h" })).toBe("resolve")
		expect(step({ timePreset: "1h" }, { startTime: "a", endTime: "b" })).toBe("resolve")
		expect(snapModeOf(0)).toBe("Load")
		expect(snapModeOf(2)).toBe("Refresh")
	})
})

describe("context window", () => {
	const step = (
		state: { window: string | null; windowZone: string | null; refreshVersion: number },
		zone: string,
	) =>
		contextWindowStep(state, zone, {
			idle: () => "idle",
			resolve: (mode) => `resolve:${mode}`,
			requestAll: (window) => `request:${window}`,
		})

	test("a window resolved under another zone re-resolves, unsnapped once the page was reloaded", () => {
		expect(step({ window: "w", windowZone: "UTC", refreshVersion: 0 }, "Asia/Tokyo")).toBe("resolve:Load")
		expect(step({ window: "w", windowZone: "UTC", refreshVersion: 1 }, "Asia/Tokyo")).toBe(
			"resolve:Refresh",
		)
	})

	test("the same zone re-requests the kept window, and nothing is asked before the first resolve", () => {
		expect(step({ window: "w", windowZone: "UTC", refreshVersion: 0 }, "UTC")).toBe("request:w")
		expect(step({ window: null, windowZone: null, refreshVersion: 0 }, "UTC")).toBe("idle")
	})
})
