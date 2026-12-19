import { Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CostBreakdownRequest, CostTimeseriesRequest, CostTotalsRequest } from "./query-engine"

const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-30 00:00:00" }

const decoders = {
	totals: Schema.decodeUnknownOption(CostTotalsRequest),
	timeseries: Schema.decodeUnknownOption(CostTimeseriesRequest),
	breakdown: Schema.decodeUnknownOption(CostBreakdownRequest),
}

/** Whether the request decodes: a refusal here is the endpoint's 400. */
const accepts = (request: keyof typeof decoders, input: unknown) => Option.isSome(decoders[request](input))

describe("cost request filters", () => {
	it("rejects a bound that matches the format but is not a real date or time", () => {
		expect(accepts("totals", { ...WINDOW, startTime: "2026-13-01 00:00:00" })).toBe(false)
		// It would read March 2nd, not the day asked for.
		expect(accepts("timeseries", { ...WINDOW, startTime: "2026-02-30 00:00:00" })).toBe(false)
		expect(accepts("breakdown", { ...WINDOW, groupBy: "region", endTime: "2026-10-30 24:00:00" })).toBe(
			false,
		)
		expect(accepts("totals", { ...WINDOW, endTime: "2028-02-29 23:59:59.999" })).toBe(true)
	})
})
