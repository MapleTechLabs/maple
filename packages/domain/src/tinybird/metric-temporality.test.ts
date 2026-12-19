import { expect, it } from "vitest"
import { METRIC_TEMPORALITY_BITS, metricTemporalities } from "./metric-temporality"

it("metric temporality mask", () => {
	// decodes each bit to its own temporality, so the mask the views write reads back
	expect.soft(metricTemporalities(METRIC_TEMPORALITY_BITS.delta)).toEqual(["delta"])
	expect.soft(metricTemporalities(METRIC_TEMPORALITY_BITS.cumulative)).toEqual(["cumulative"])

	// names every temporality a mask holds, and none for a gauge or an hour before the column
	expect.soft(metricTemporalities(0)).toEqual([])
	expect.soft(metricTemporalities(1)).toEqual(["delta"])
	expect.soft(metricTemporalities(2)).toEqual(["cumulative"])
	expect.soft(metricTemporalities(3)).toEqual(["delta", "cumulative"])
})
