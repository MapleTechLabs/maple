import { expect, it } from "vitest"
import { gcpRollupBucketSeconds, gcpSparklineBucketSeconds } from "./list-model"

it("draws a day or longer in whole hours, which the hourly rollup can serve", () => {
	expect.soft(gcpSparklineBucketSeconds("2026-07-02 00:00:00", "2026-07-02 06:00:00")).toBe(900)
	expect.soft(gcpSparklineBucketSeconds("2026-07-02 00:00:00", "2026-07-03 00:00:00")).toBe(3600)
	// A relative day a second too long keeps its 24 buckets instead of doubling their width.
	expect.soft(gcpSparklineBucketSeconds("2026-07-02 00:00:00", "2026-07-03 00:00:01")).toBe(3600)
	expect.soft(gcpSparklineBucketSeconds("2026-07-02 00:00:00", "2026-07-09 00:00:00")).toBe(25_200)
	expect.soft(gcpRollupBucketSeconds(300)).toBe(300)
	expect.soft(gcpRollupBucketSeconds(6300)).toBe(7200)
})
