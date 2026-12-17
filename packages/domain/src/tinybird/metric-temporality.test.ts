import { describe, expect, it } from "vitest"
import { METRIC_TEMPORALITY_BITS, metricTemporalities } from "./metric-temporality"

describe("metric temporality mask", () => {
	it("decodes each bit to its own temporality, so the mask the views write reads back", () => {
		expect(metricTemporalities(METRIC_TEMPORALITY_BITS.delta)).toEqual(["delta"])
		expect(metricTemporalities(METRIC_TEMPORALITY_BITS.cumulative)).toEqual(["cumulative"])
	})

	it("names every temporality a mask holds, and none for a gauge or an hour before the column", () => {
		expect(metricTemporalities(0)).toEqual([])
		expect(metricTemporalities(1)).toEqual(["delta"])
		expect(metricTemporalities(2)).toEqual(["cumulative"])
		expect(metricTemporalities(3)).toEqual(["delta", "cumulative"])
	})
})
