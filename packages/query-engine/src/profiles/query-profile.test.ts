import { describe, expect, it } from "vitest"
import { detectQuotaSetting, stripTinybirdRestrictedSettings } from "./query-profile"

describe("stripTinybirdRestrictedSettings", () => {
	it("returns the same object when nothing is restricted", () => {
		const settings = { maxExecutionTime: 15, maxThreads: 4 }
		expect(stripTinybirdRestrictedSettings(settings)).toBe(settings)
	})
})

describe("detectQuotaSetting", () => {
	// Regression: production saw an UNKNOWN_IDENTIFIER (code 47) error tagged
	// as WarehouseQuotaExceededError because the old regex matched the bare
	// substring `max_execution_time` inside the SETTINGS clause that ClickHouse
	// echoes back in every error message.
	const PROD_UNKNOWN_IDENTIFIER_MESSAGE =
		"Unknown expression or function identifier 'SampleRate' in scope SELECT toStartOfInterval(Timestamp, toIntervalSecond(3600)) AS bucket FROM service_overview_spans WHERE OrgId = 'org_1' SETTINGS max_execution_time = 30, max_memory_usage = 4000000000."

	it("does not mis-classify UNKNOWN_IDENTIFIER as a quota error (with structured fields)", () => {
		expect(
			detectQuotaSetting(PROD_UNKNOWN_IDENTIFIER_MESSAGE, "47", "UNKNOWN_IDENTIFIER"),
		).toBeUndefined()
	})

	it("does not mis-classify UNKNOWN_IDENTIFIER as a quota error (message only)", () => {
		// Even without structured code/type, the tightened patterns must
		// ignore the echoed `SETTINGS max_execution_time = ...` clause.
		expect(detectQuotaSetting(PROD_UNKNOWN_IDENTIFIER_MESSAGE)).toBeUndefined()
	})
})
