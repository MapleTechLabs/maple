import { Array as Arr, Number as Num } from "effect"
import { describe, expect, it } from "vitest"
import { LAB_API_OVERVIEW, LAB_ENDPOINT_SERIES, LAB_ENDPOINTS } from "./service-api-fixture"

describe("service API lab", () => {
	it("aligns every endpoint with the overview across the captured 12 hours", () => {
		const buckets = Arr.map(LAB_API_OVERVIEW.buckets, (point) => point.bucket)
		expect(buckets).toHaveLength(52)
		expect(buckets[0]).toBe("2026-10-24T03:00:00.000Z")
		expect(buckets.at(-1)).toBe("2026-10-24T14:54:00.000Z")
		for (const { spanName } of LAB_ENDPOINTS) {
			const points = Arr.filter(LAB_ENDPOINT_SERIES, (point) => point.spanName === spanName)
			expect(
				Arr.map(points, (point) => point.bucket),
				spanName,
			).toEqual(buckets)
		}
	})

	it("keeps HTTP errors within the classified request counts in every bucket", () => {
		for (const point of [...LAB_API_OVERVIEW.buckets, ...LAB_ENDPOINT_SERIES]) {
			const errors = Num.sum(point.http4xxCount, point.http5xxCount)
			expect(errors).toBeLessThanOrEqual(point.httpStatusCount)
			expect(point.httpStatusCount).toBeLessThanOrEqual(point.httpClassifiedSpanCount)
		}
	})
})
