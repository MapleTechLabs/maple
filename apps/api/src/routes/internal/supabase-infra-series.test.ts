import { DateTime } from "effect"
import { describe, expect, it } from "vitest"
import { mergeSupabaseSeries } from "./supabase-infra-series"

const at = (iso: string) => DateTime.makeUnsafe(iso)

const gauge = (iso: string, memoryAvg: number) => ({
	bucket: at(iso),
	memoryAvg,
	memoryMax: memoryAvg,
	memoryTotal: 1024,
	diskUsed: 0.1,
	diskSize: 2048,
	dbSize: 512,
	connectionsAvg: 5,
	connectionsMax: 6,
	maxConnections: 60,
	poolerClients: 2,
	authUsers: 3,
	authSamples: 5,
	postgrestPoolMax: 10,
	postgrestPoolInUse: 1,
	postgrestPoolWaiting: 0,
})

describe("mergeSupabaseSeries", () => {
	it("leaves every counter series empty, CPU included, for a bucket only the gauges have", () => {
		const rows = mergeSupabaseSeries([gauge("2026-07-02T00:00:00Z", 0.5)], [])
		expect(rows[0]?.cacheHitRatio).toBeNull()
		expect(rows[0]?.cpu).toBeNull()
		expect(rows[0]?.commitsPerSecond).toBeNull()
		expect(rows[0]?.networkRxPerSecond).toBeNull()
		expect(rows[0]?.diskWritePerSecond).toBeNull()
	})
})
