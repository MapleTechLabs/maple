import { Array as Arr, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import { buildFixedMetric } from "./definitions/fixed-metric"
import { fixedMetricModel, hasRequests, throughputPlot } from "./fixed-metric-series"

const NOW = Date.UTC(2026, 9, 2)
const at = (minute: number) => `2026-10-01T10:${Str.padStart(2, "0")(String(minute))}:00.000Z`
const busy = (minute: number) => ({
	bucket: at(minute),
	throughput: 120,
	errorRate: 0.02,
	p50LatencyMs: 40,
	p95LatencyMs: 180,
	p99LatencyMs: 320,
	apdexScore: 0.98,
	totalCount: 120,
	partial: false,
})
/** What `fillServiceDetailPoints` writes for a bucket no request landed in. */
const silent = (minute: number) => ({
	...busy(minute),
	throughput: 0,
	errorRate: 0,
	p50LatencyMs: 0,
	p95LatencyMs: 0,
	p99LatencyMs: 0,
	apdexScore: 0,
	totalCount: 0,
})
const rows = [
	...Arr.makeBy(10, busy),
	...Arr.makeBy(10, (index) => silent(index + 10)),
	...Arr.makeBy(10, (index) => busy(index + 20)),
]

describe("a bucket without requests", () => {
	it("keeps its zero volume and has no rate, latency or Apdex", () => {
		const model = fixedMetricModel(rows, "UTC", NOW)
		assert.deepInclude(model.plotRows[12], {
			throughput: 0,
			errorRate: null,
			p50LatencyMs: null,
			p95LatencyMs: null,
			p99LatencyMs: null,
			apdexScore: null,
		})
		assert.deepInclude(model.plotRows[3], { errorRate: 0.02, apdexScore: 0.98 })
		assert.strictEqual(throughputPlot(model, false).rows[12]?.errorThroughput, 0)
	})

	it("keeps a real zero: requests that all succeeded, or all took no time", () => {
		const model = fixedMetricModel([{ ...busy(0), errorRate: 0, p50LatencyMs: 0 }], "UTC", NOW)
		assert.deepInclude(model.plotRows[0], { errorRate: 0, p50LatencyMs: 0 })
	})

	it("has no tooltip row on the error rate and Apdex charts", () => {
		for (const [chart, label] of [
			["ErrorRate", "Error rate"],
			["Apdex", "Apdex"],
		] as const) {
			const built = buildFixedMetric({
				_tag: "FixedMetric",
				chart,
				rows,
				colors: {},
				timeZone: "UTC",
				nowMs: NOW,
				gradientPrefix: "test",
				showTooltip: true,
				perSecond: false,
			} as never)
			const rowsAt = (index: number) => {
				const datum = fixedMetricModel(rows, "UTC", NOW).plotRows[index]
				const tooltip = built.tooltipOf?.([{ datum }] as never)
				return tooltip?._tag === "Some" && tooltip.value._tag === "Bucket"
					? Arr.map(tooltip.value.rows, (row) => row.label)
					: null
			}
			assert.deepEqual(rowsAt(3), [label])
			assert.deepEqual(rowsAt(12), [])
		}
	})

	it("leaves a window of them with nothing to chart", () => {
		assert.isFalse(hasRequests([]))
		assert.isFalse(hasRequests(Arr.makeBy(5, silent)))
		assert.isTrue(hasRequests(rows))
		// Volume counted before sampling still shows, though no trace was kept.
		assert.isTrue(hasRequests([{ ...silent(0), throughput: 40 }]))
	})
})
