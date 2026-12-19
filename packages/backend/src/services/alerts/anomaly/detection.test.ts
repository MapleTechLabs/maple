import { describe, expect, it } from "vitest"
import {
	capBusiestLogSeries,
	blendGoldenHours,
	errorSpikeBaselineKey,
	evaluateErrorSpike,
	evaluateGoldenSignals,
	evaluateLogVolume,
	healthyErrorSpikeRecovery,
	isWatchedEnvironment,
	rekeyedErrorSpikeBaselines,
	SENSITIVITY,
	windowBaseline,
	type GoldenSignalSeries,
} from "./detection"
import { Option, Array as Arr } from "effect"

const normalConfig = { sensitivity: SENSITIVITY.normal }

const goldenBaseline = (overrides?: Partial<{ requestCount: number; errorCount: number; p95Ms: number }>) =>
	Array.from({ length: 21 }, () => ({
		requestCount: 6000,
		errorCount: 60, // 1% error rate
		p95Ms: 200,
		...overrides,
	}))

const goldenSeries = (
	current: GoldenSignalSeries["current"],
	baseline = goldenBaseline(),
	sameTime: GoldenSignalSeries["sameTime"] = [],
): GoldenSignalSeries => ({
	serviceName: "api",
	deploymentEnv: "production",
	current,
	baseline,
	sameTime,
})

const byKey = (evaluations: ReturnType<typeof evaluateGoldenSignals>, signal: string) => {
	const found = Option.getOrUndefined(Arr.findFirst(evaluations, (e) => e.signalType === signal))
	if (!found) throw new Error(`missing evaluation for ${signal}`)
	return found
}

describe("evaluateGoldenSignals — error rate", () => {
	it("skips when the baseline has too few samples", () => {
		const evals = evaluateGoldenSignals(
			goldenSeries({ requestCount: 3000, errorCount: 300, p95Ms: 200 }, goldenBaseline().slice(0, 4)),
			normalConfig,
		)
		expect(byKey(evals, "error_rate").status).toBe("skipped")
	})
})

it("evaluateGoldenSignals — p95 latency", () => {
	{
		// breaches on a sustained 3x p95 regression
		const evals = evaluateGoldenSignals(
			goldenSeries({ requestCount: 3000, errorCount: 30, p95Ms: 600 }),
			normalConfig,
		)
		const e = byKey(evals, "latency_p95")
		expect.soft(e.status).toBe("breached")
		expect.soft(e.severity).toBe("warning")
	}
	{
		// ignores a rise under 250ms however large the ratio
		const evals = evaluateGoldenSignals(
			goldenSeries({ requestCount: 3000, errorCount: 30, p95Ms: 260 }, goldenBaseline({ p95Ms: 20 })),
			normalConfig,
		)
		expect.soft(byKey(evals, "latency_p95").status).toBe("healthy")
	}
	{
		// keeps a 4x rise under 500ms at warning
		const e = byKey(
			evaluateGoldenSignals(
				goldenSeries(
					{ requestCount: 3000, errorCount: 30, p95Ms: 350 },
					goldenBaseline({ p95Ms: 50 }),
				),
				normalConfig,
			),
			"latency_p95",
		)
		expect.soft(e.status).toBe("breached")
		expect.soft(e.severity).toBe("warning")
	}
})

describe("evaluateGoldenSignals — throughput", () => {
	it("stays healthy on a large but non-outage traffic reduction", () => {
		// Baseline 6000/h = 100/min; current 1800 over the hour = 30/min.
		const evals = evaluateGoldenSignals(
			goldenSeries({ requestCount: 1800, errorCount: 18, p95Ms: 200 }),
			normalConfig,
		)
		expect(byKey(evals, "throughput").status).toBe("healthy")
	})

	// Rates 5/10/40 per minute exercise a highly variable but well-covered
	// baseline. Even here, only a near-total outage should affect health.
	const highVarianceBaseline = [
		...Array.from({ length: 7 }, () => ({ requestCount: 300, errorCount: 0, p95Ms: 200 })),
		...Array.from({ length: 7 }, () => ({ requestCount: 600, errorCount: 0, p95Ms: 200 })),
		...Array.from({ length: 7 }, () => ({ requestCount: 2400, errorCount: 0, p95Ms: 200 })),
	]

	it("breaches on a near-total outage", () => {
		{
			const evals = evaluateGoldenSignals(
				goldenSeries({ requestCount: 3, errorCount: 0, p95Ms: 200 }, highVarianceBaseline),
				normalConfig,
			)
			expect.soft(byKey(evals, "throughput").status).toBe("breached")
		}
		{
			// stays fireable on high-variance series with a non-negative outage threshold
			const noisy = Array.from({ length: 21 }, (_, i) => ({
				requestCount: i % 2 === 0 ? 600 : 12000,
				errorCount: 0,
				p95Ms: 200,
			}))
			const evals = evaluateGoldenSignals(
				goldenSeries({ requestCount: 0, errorCount: 0, p95Ms: 0 }, noisy),
				{ sensitivity: SENSITIVITY.low }, // k=6 worst case
			)
			const e = byKey(evals, "throughput")
			expect.soft(e.threshold).toBeGreaterThan(0)
			expect.soft(e.status).toBe("breached")
		}
	})
})

describe("evaluateLogVolume", () => {
	const logSeries = (errorLogCount: number, baselineCount = 120) => ({
		serviceName: "api",
		deploymentEnv: "production",
		current: { errorLogCount },
		baseline: Array.from({ length: 21 }, () => ({ errorLogCount: baselineCount })),
		sameTime: [],
	})

	it("breaches on a big error-log burst", () => {
		// Baseline 120/h = 2/min; current 600 in the hour = 10/min.
		const e = evaluateLogVolume(logSeries(600), normalConfig)
		expect(e.status).toBe("breached")
	})
})

describe("evaluateErrorSpike", () => {
	const nowMs = Date.parse("2026-06-11T12:00:00Z")
	const oldIssue = new Map([["fp1", nowMs - 7 * 24 * 60 * 60 * 1000]])
	const spikeConfig = { sensitivity: SENSITIVITY.normal, issueFirstSeenAt: oldIssue, nowMs }
	const observation = (count: number) => ({
		fingerprintHash: "fp1",
		serviceName: "api",
		deploymentEnv: "production",
		count,
	})

	it("emits a zero-valued recovery when an open fingerprint disappears", () => {
		const e = healthyErrorSpikeRecovery(observation(0), 1, spikeConfig)
		expect(e.status).toBe("healthy")
		expect(e.value).toBe(0)
		expect(e.baselineMedian).toBe(1)
	})
})

describe("rekeyedErrorSpikeBaselines", () => {
	const nowMs = Date.parse("2026-06-11T12:00:00Z")
	const monthAgo = nowMs - 30 * 24 * 60 * 60 * 1000
	const observed = (fingerprintHash: string, count: number, deploymentEnv = "production") => ({
		fingerprintHash,
		serviceName: "api",
		deploymentEnv,
		count,
	})
	const row = (fingerprintHash: string, totalCount: number, deploymentEnv = "production") => ({
		fingerprintHash,
		deploymentEnv,
		totalCount,
	})
	const baselineOf = (
		baselines: ReturnType<typeof rekeyedErrorSpikeBaselines>,
		fingerprintHash: string,
		deploymentEnv = "production",
	) => baselines.get(errorSpikeBaselineKey(fingerprintHash, deploymentEnv))

	// A steady 100 per half hour. `old` was re-keyed to `new` an hour ago: 334 half hours on the
	// old hash, 2 on the new one, and lineage pairs them.
	const rekeyedRows = [row("old", 33_400), row("new", 200)]
	const previousByHash = new Map([["new", ["old"]]])
	const noLineage = new Map<string, ReadonlyArray<string>>()
	// Every issue here is a month old, so the "too young" guard does not apply.
	const spikeConfig = {
		sensitivity: SENSITIVITY.normal,
		issueFirstSeenAt: new Map([
			["new", monthAgo],
			["quiet", monthAgo],
			["busy", monthAgo],
		]),
		nowMs,
	}

	it("does not mix environments and keeps two hashes a user merged into one issue on independent baselines", () => {
		{
			const baselines = rekeyedErrorSpikeBaselines(
				[observed("new", 100), observed("new", 100, "staging")],
				[...rekeyedRows, row("old", 3_360, "staging")],
				previousByHash,
			)
			expect.soft(baselineOf(baselines, "new")).toEqual({ totalCount: 33_600 })
			expect.soft(baselineOf(baselines, "new", "staging")).toEqual({ totalCount: 3_360 })
		}

		{
			// One issue owns both, but lineage does not relate them: 1 and 1,000 per half hour.
			const observations = [observed("quiet", 100), observed("busy", 1000)]
			const baselines = rekeyedErrorSpikeBaselines(
				observations,
				[row("quiet", 336), row("busy", 336_000)],
				noLineage,
			)
			const [quiet, busy] = Arr.map(observations, (observation) =>
				evaluateErrorSpike(
					observation,
					baselineOf(baselines, observation.fingerprintHash),
					spikeConfig,
				),
			)
			// λ = 1; threshold = max(1 + 20, 4, 20) = 21. Against the pooled history it was 4,004.
			expect
				.soft(quiet)
				.toMatchObject({ status: "breached", value: 100, baselineMedian: 1, threshold: 21 })
			// λ = 1000; threshold = max(1000 + 94.9, 4000, 20) = 4000.
			expect
				.soft(busy)
				.toMatchObject({ status: "healthy", value: 1000, baselineMedian: 1000, threshold: 4000 })
		}
	})
})

describe("capBusiestLogSeries", () => {
	const series = (serviceName: string, errorLogCount: number, baselineHours: number) => ({
		serviceName,
		deploymentEnv: "production",
		current: { errorLogCount },
		baseline: Array.from({ length: baselineHours }, () => ({ errorLogCount: 5 })),
		sameTime: [],
	})

	it("keeps the busiest series regardless of input order", () => {
		// ClickHouse GROUP BY order is arbitrary; an unsorted slice could drop
		// the busy (or already-anomalous) series and let the no-data sweep
		// falsely resolve their open incidents.
		const quiet = Array.from({ length: 5 }, (_, i) => series(`quiet-${i}`, 1, 0))
		const busy = series("busy", 5000, 21)
		const capped = capBusiestLogSeries([...quiet, busy], 3)
		expect(capped[0]?.serviceName).toBe("busy")
		expect(capped).toHaveLength(3)
	})
})

describe("latency baseline across hours with different distributions", () => {
	it("keeps each window's p95 a real hourly p95, so a clear regression still breaches", () => {
		// Every previous day: 100 ms at 08:00 and 09:00, 1,000 ms at 10:00 and 11:00. At 10:30 the
		// windows' true p95s are about 100, 1,000 and 1,000 ms; averaging would invent 550 ms samples.
		const now = Date.parse("2026-11-10T10:30:00Z")
		const midnight = Date.parse("2026-11-10T00:00:00Z")
		const hours = new Map<number, { requestCount: number; errorCount: number; p95Ms: number }>()
		for (let day = 1; day <= 7; day++) {
			for (const [h, p95Ms] of [
				[8, 100],
				[9, 100],
				[10, 1000],
				[11, 1000],
			] as const) {
				hours.set(midnight - day * 24 * 60 * 60 * 1000 + h * 60 * 60 * 1000, {
					requestCount: 6000,
					errorCount: 0,
					p95Ms,
				})
			}
		}
		const { all, sameTime } = windowBaseline(hours, now, blendGoldenHours)
		expect(new Set(Arr.map(all, (w) => w.p95Ms))).toEqual(new Set([100, 1000]))
		const e = byKey(
			evaluateGoldenSignals(
				{
					serviceName: "api",
					deploymentEnv: "production",
					current: { requestCount: 6000, errorCount: 0, p95Ms: 2500 },
					baseline: all,
					sameTime,
				},
				normalConfig,
			),
			"latency_p95",
		)
		expect(e.status).toBe("breached")
	})
})

describe("environment filter", () => {
	it("watches a non-production environment the org opted in", () => {
		expect(isWatchedEnvironment("staging", [])).toBe(false)
		expect(isWatchedEnvironment("staging", ["staging"])).toBe(true)
		expect(isWatchedEnvironment("production", [])).toBe(true)
	})
})
