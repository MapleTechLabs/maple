import { expect, it } from "vitest"
import { DEFAULT_RETENTION_DAYS } from "../retention"
import { migrationUsageOf } from "./usage"

it("costs what the same amount of live data does", () => {
	const retention = { ...DEFAULT_RETENTION_DAYS, logs: 30, metrics: 365.25 }
	// $5 per million, whatever their size.
	expect.soft(migrationUsageOf("events", { records: 2_000_000, bytes: 9e12 }, retention)).toEqual({
		ingestUsd: 10,
		storageUsd: 0,
	})
	// $0.15 per GB received, and again per GB and month kept.
	const tenGb = { records: 1, bytes: 10_000_000_000 }
	const logs = migrationUsageOf("logs", tenGb, retention)
	expect.soft(logs.ingestUsd).toBeCloseTo(1.5, 9)
	expect.soft(logs.storageUsd).toBeCloseTo(1.4784, 4)
	expect.soft(migrationUsageOf("metrics", tenGb, retention).storageUsd).toBeCloseTo(18, 9)
})
