// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { describe, it } from "@effect/vitest"
import { Array as Arr, Effect } from "effect"
import { beforeEach, expect, vi } from "vitest"
import { mockedWarehouse } from "./testing"

const runWarehouseQueryMock = vi.fn()

vi.mock("./effect-utils", async () => {
	const actual = await vi.importActual<typeof import("./effect-utils")>("./effect-utils")
	return {
		...actual,
		runWarehouseQuery: (...args: unknown[]) => runWarehouseQueryMock(...args),
	}
})

import { listMetrics } from "./metrics"

const row = (metricName: string, extra: Record<string, unknown>) => ({
	metricName,
	metricType: "sum",
	serviceName: "api",
	metricDescription: "",
	metricUnit: "1",
	dataPointCount: 10,
	firstSeen: "2026-02-01 00:00:00",
	lastSeen: "2026-02-01 01:00:00",
	isMonotonic: 1,
	...extra,
})

describe("listMetrics", () => {
	beforeEach(() => {
		runWarehouseQueryMock.mockReset()
	})

	it.effect("names each metric's temporalities from the catalog's mask", () =>
		Effect.gen(function* () {
			runWarehouseQueryMock.mockReturnValue(
				Effect.succeed({
					data: [
						row("jobs.cumulative", { temporalities: 2 }),
						row("jobs.delta", { temporalities: 1 }),
						row("jobs.both", { temporalities: 3 }),
						row("jobs.unknown", { temporalities: 0 }),
						// A cluster without the column answers rows that carry no mask at all.
						row("jobs.plain", {}),
					],
				}),
			)
			const { data } = yield* listMetrics({
				data: { startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" },
			})
			expect(Arr.map(data, (metric) => [metric.metricName, metric.temporalities])).toEqual([
				["jobs.cumulative", ["cumulative"]],
				["jobs.delta", ["delta"]],
				["jobs.both", ["delta", "cumulative"]],
				["jobs.unknown", []],
				["jobs.plain", []],
			])
		}).pipe(mockedWarehouse),
	)
})
