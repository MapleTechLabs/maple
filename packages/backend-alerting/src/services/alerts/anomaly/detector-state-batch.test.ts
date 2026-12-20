import { describe, expect, it } from "vitest"

import { DETECTOR_STATE_UPSERT_CHUNK, effectiveOtherStates } from "./detector-state-batch"

describe("batchDetectorStates", () => {
	it("keeps the default chunk under the 65535 bound-parameter cap at 17 columns", () => {
		expect(DETECTOR_STATE_UPSERT_CHUNK * 17).toBeLessThan(65535)
	})
})

describe("effectiveOtherStates", () => {
	const persistedRow = (detectorKey: string) => ({
		detectorKey,
		fingerprintHash: `fp_${detectorKey}`,
		lastSampleCount: 10,
	})

	it("drops a sibling whose buffered write already released the incident", () => {
		{
			// The regression: under the old per-row writes, b's `openIncidentId = null`
			// was already persisted by the time a resolved. With the flush deferred, the
			// database still lists b, so without this overlay a would see a live sibling
			// that has in fact recovered.
			const others = effectiveOtherStates({
				persisted: [persistedRow("b")],
				pending: [{ detectorKey: "b", openIncidentId: null }],
				currentDetectorKey: "a",
				incidentId: "inc_1",
			})
			expect.soft(others).toEqual([])
		}
		{
			// counts a sibling that only attached during this tick
			// Not in the database yet, so the raw query would miss it and the incident
			// would resolve out from under a series that just joined it.
			const others = effectiveOtherStates({
				persisted: [],
				pending: [
					{
						detectorKey: "b",
						openIncidentId: "inc_1",
						fingerprintHash: "fp_b",
						lastSampleCount: 7,
					},
				],
				currentDetectorKey: "a",
				incidentId: "inc_1",
			})
			expect.soft(others).toEqual([{ detectorKey: "b", fingerprintHash: "fp_b", lastSampleCount: 7 }])
		}
	})
})
