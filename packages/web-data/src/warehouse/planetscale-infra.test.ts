import { describe, expect, it } from "vitest"
import { planetscaleInfraRow } from "./planetscale-infra"

const base = { bucket: "2026-07-02 00:00:00", storageSamples: "4", walSamples: "4" }

describe("planetscaleInfraRow", () => {
	it("keeps a field a stale API omits as a gap, not a zero", () => {
		const row = planetscaleInfraRow({ ...base, walBytes: "0" })
		expect(row.storageCapacityBytes).toBeNull()
		expect(row.storageUsedBytes).toBeNull()
		// An explicitly reported zero stays a value.
		expect(row.walBytes).toBe(0)
	})

	it("gates each workload series on its own sample count", () => {
		const row = planetscaleInfraRow({
			...base,
			queriesSamples: "0",
			queries: "0",
			queryErrorsSamples: "3",
			queryErrors: "2",
			rowsReadSamples: "3",
			rowsRead: "100",
			rowsWrittenSamples: "0",
			rowsWritten: "0",
			latencyP50Samples: "3",
			latencyP50Ms: "1.5",
			latencyP99Samples: "0",
			latencyP99Ms: "0",
		})
		expect(row.queries).toBeNull()
		expect(row.queryErrors).toBe(2)
		expect(row.rowsRead).toBe(100)
		expect(row.rowsWritten).toBeNull()
		expect(row.latencyP50Ms).toBe(1.5)
		expect(row.latencyP99Ms).toBeNull()
	})

	it("keeps instance RAM when the SKU has no CPU figure", () => {
		const row = planetscaleInfraRow({
			...base,
			clusterSamples: "2",
			clusterCpuSamples: "0",
			clusterCpuCores: "0",
			clusterRamSamples: "2",
			clusterRamBytes: "4294967296",
			clusterName: "PS-10",
		})
		expect(row.clusterCpuCores).toBeNull()
		expect(row.clusterRamBytes).toBe(4294967296)
		expect(row.clusterName).toBe("PS-10")
	})
})
