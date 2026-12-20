import { describe, expect, it } from "vitest"
import { shouldEnableSelfTelemetry } from "./telemetry"

describe("shouldEnableSelfTelemetry", () => {
	it("disables keyless self-telemetry against hosted Maple ingest endpoints", () => {
		expect(shouldEnableSelfTelemetry("https://ingest.maple.dev", undefined)).toBe(false)
		expect(shouldEnableSelfTelemetry("https://ingest.maple.dev/", "")).toBe(false)
		expect(shouldEnableSelfTelemetry("https://ingest.eu.maple.dev", "   ")).toBe(false)
	})

	it("keeps self-telemetry enabled with an ingest key or custom proxy endpoint", () => {
		expect(shouldEnableSelfTelemetry("https://ingest.maple.dev", "mpk_live_123")).toBe(true)
		expect(shouldEnableSelfTelemetry("http://localhost:3474", undefined)).toBe(true)
		expect(shouldEnableSelfTelemetry("https://ingest.example.com", undefined)).toBe(true)
		expect(shouldEnableSelfTelemetry("https://ingest.maple.dev/proxy", undefined)).toBe(true)
	})
})
