import { afterEach, describe, expect, it, vi } from "vitest"
import {
	ingestEndpointForRegion,
	resetKeylessWarningsForTests,
	resetRegionWarningsForTests,
	resolveIngestEndpoint,
	warnIfKeylessMapleIngest,
} from "./region"
import * as Arr from "effect/Array"

afterEach(() => {
	resetRegionWarningsForTests()
	resetKeylessWarningsForTests()
	vi.restoreAllMocks()
})

describe("region", () => {
	it("falls back to the default region with one warning for an unknown value", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		expect(ingestEndpointForRegion("mars")).toBe("https://ingest.maple.dev")
		expect(ingestEndpointForRegion("mars")).toBe("https://ingest.maple.dev")
		expect(warn).toHaveBeenCalledTimes(1)
	})

	it("lets any explicit endpoint beat any region", () => {
		expect(
			resolveIngestEndpoint({ endpoints: [undefined, "https://collector.local/"], regions: ["eu"] }),
		).toBe("https://collector.local")
		expect(resolveIngestEndpoint({ endpoints: [undefined, ""], regions: [undefined, "eu"] })).toBe(
			"https://ingest.eu.maple.dev",
		)
	})

	it("warns once about a keyless write to the hosted ingest, and never behind a proxy", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const keyless = { logPrefix: "[t]", hasIngestKey: false, hint: "hint" }
		warnIfKeylessMapleIngest({ ...keyless, endpoint: "https://telemetry.example.com" })
		warnIfKeylessMapleIngest({ ...keyless, endpoint: "https://ingest.maple.dev", hasIngestKey: true })
		expect(warn).not.toHaveBeenCalled()

		warnIfKeylessMapleIngest({ ...keyless, endpoint: "https://ingest.maple.dev" })
		warnIfKeylessMapleIngest({ ...keyless, endpoint: "https://ingest.maple.dev" })
		expect(warn).toHaveBeenCalledTimes(1)
		expect(String(Arr.getUnsafe(Arr.getUnsafe(warn.mock.calls, 0), 0))).toContain("401")
	})
})
