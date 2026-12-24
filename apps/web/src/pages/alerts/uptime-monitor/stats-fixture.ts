/**
 * The uptime monitor page's check stats over a fixture shaped like production checks: checks from 14
 * hours before the clock, TTFB carrying the time, transfer near 0, a few failures and a 90-minute stop.
 * The page's tests, parity baselines and lab read it.
 */
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, DateTime, Array as Arr, Order, Record as Rec } from "effect"
import { httpMonitor } from "../../../kit/uptime/test-monitors"
import type { CheckPoint, CheckSample, CheckStats, PhasePoint, UptimeWindow } from "./stats"

/** The page's bucket width per window: 24 hours read as 15-minute buckets, an hour as 1-minute ones. */
const WINDOWS = {
	"1h": { windowMs: 3_600_000, bucketMs: 60_000 },
	"24h": { windowMs: 86_400_000, bucketMs: 900_000 },
	"7d": { windowMs: 604_800_000, bucketMs: 3_600_000 },
} as const
/** A check every 100 s, as a 30 s monitor's spans thin out over a day. */
export const CHECK_EVERY_MS = 100_000
/** Checks only started recording phases (and, here, running) 10 hours into the day. */
const checksStartMs = (nowMs: number) => Num.subtract(nowMs, Num.multiply(14, 3_600_000))

/** A seeded generator, so the lab draws the same checks on every load. */
const jitter = (seed: number): number => {
	const x = Num.multiply(Math.sin(Num.multiply(seed, 12.9898)), 43758.5453)
	return Num.subtract(x, Math.floor(x))
}

/** The checker stopped for 90 minutes four hours ago: the chart breaks its line there. */
const inOutage = (atMs: number, nowMs: number): boolean =>
	atMs >= Num.subtract(nowMs, Num.multiply(4, 3_600_000)) &&
	atMs < Num.subtract(nowMs, Num.multiply(2.5, 3_600_000))

const sampleAt = (atMs: number, index: number, nowMs: number): CheckSample => {
	const refused = atMs === Num.sum(checksStartMs(nowMs), Num.multiply(50, 60_000))
	// A few 503s, one about 23 minutes ago, so the Checks table's Failed filter has rows in every window.
	const unavailable = Num.remainder(index, 389) === 0 || index === 490
	const failed = refused || unavailable
	const spike = Num.remainder(index, 97) === 0 ? 3 : 1
	const phases = {
		dnsMs: Num.sum(4, Num.multiply(jitter(index), 11)),
		connectMs: Num.sum(3, Num.multiply(jitter(Num.sum(index, 0.1)), 6)),
		tlsMs: Num.sum(6, Num.multiply(jitter(Num.sum(index, 0.2)), 9)),
		ttfbMs: Num.multiply(Num.sum(70, Num.multiply(jitter(Num.sum(index, 0.3)), 120)), spike),
		transferMs: Num.remainder(index, 13) === 0 ? Num.multiply(jitter(Num.sum(index, 0.4)), 2) : 0,
	}
	const total = Arr.reduce(Rec.values(phases), 0, (sum, ms) => Num.sum(sum, ms))
	return {
		at: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
		durationMs: failed ? 2_400 : Num.increment(total),
		ok: !failed,
		statusCode: refused ? null : unavailable ? 503 : 200,
		error: refused ? "connect ECONNREFUSED" : unavailable ? "Expected status 2xx, got 503" : null,
		traceId: `lab-${index}`,
		phases: failed ? null : phases,
	}
}

const quantile = (sorted: ReadonlyArray<number>, q: number): number =>
	sorted[
		Num.ReducerMin.combine(
			Num.decrement(sorted.length),
			Num.ReducerMax.combine(0, Num.decrement(Math.ceil(Num.multiply(sorted.length, q)))),
		)
	] ?? 0

const mean = (values: ReadonlyArray<number>): number =>
	values.length === 0
		? 0
		: Num.divideUnsafe(
				Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value)),
				values.length,
			)

/** The window's checks as the warehouse would answer, ending at `nowMs`. */
export const checkStatsFixture = (
	window: UptimeWindow,
	nowMs: number,
	checkEveryMs: number = CHECK_EVERY_MS,
): CheckStats => {
	const { windowMs, bucketMs: stepMs } = WINDOWS[window]
	const startMs = Num.subtract(nowMs, windowMs)
	const firstMs = checksStartMs(nowMs)
	const checkCount = Math.floor(Num.divideUnsafe(Num.subtract(nowMs, firstMs), checkEveryMs))
	const samples = Arr.filter(
		Array.from({ length: checkCount }, (_, index) =>
			sampleAt(Num.sum(firstMs, Num.multiply(index, checkEveryMs)), index, nowMs),
		),
		(sample) => toEpochMs(sample.at) >= startMs && !inOutage(toEpochMs(sample.at), nowMs),
	)
	const buckets = Array.from({ length: Num.divideUnsafe(windowMs, stepMs) }, (_, index) =>
		Num.sum(startMs, Num.multiply(index, stepMs)),
	)
	const inBucket = (bucketMs: number) =>
		Arr.filter(samples, (sample) => {
			const at = toEpochMs(sample.at)
			return at >= bucketMs && at < Num.sum(bucketMs, stepMs)
		})
	// Like the warehouse (`trimSparseLeadingBuckets`), the points start at the first bucket with a check.
	const firstCheckMs = samples[0] === undefined ? startMs : toEpochMs(samples[0].at)
	const points = Arr.flatMap(buckets, (bucketMs): ReadonlyArray<CheckPoint> => {
		const checks = inBucket(bucketMs)
		const sorted = Arr.sort(
			Arr.map(checks, (sample) => sample.durationMs),
			Order.Number,
		)
		if (Num.sum(bucketMs, stepMs) <= firstCheckMs) return []
		return [
			{
				bucket: DateTime.formatIso(DateTime.makeUnsafe(bucketMs)),
				errorRate:
					checks.length === 0
						? 0
						: Num.divideUnsafe(Arr.filter(checks, (sample) => !sample.ok).length, checks.length),
				p50LatencyMs: quantile(sorted, 0.5),
				p95LatencyMs: quantile(sorted, 0.95),
				p99LatencyMs: quantile(sorted, 0.99),
				totalCount: checks.length,
				partial: Num.sum(bucketMs, stepMs) > nowMs,
			},
		]
	})
	const phases = Arr.flatMap(buckets, (bucketMs): ReadonlyArray<PhasePoint> => {
		const timed = Arr.flatMap(inBucket(bucketMs), (sample) =>
			sample.phases === null ? [] : [sample.phases],
		)
		return timed.length === 0
			? []
			: [
					{
						bucket: DateTime.formatIso(DateTime.makeUnsafe(bucketMs)),
						timedChecks: timed.length,
						dnsMs: mean(Arr.map(timed, (phase) => phase.dnsMs)),
						connectMs: mean(Arr.map(timed, (phase) => phase.connectMs)),
						tlsMs: mean(Arr.map(timed, (phase) => phase.tlsMs)),
						ttfbMs: mean(Arr.map(timed, (phase) => phase.ttfbMs)),
						transferMs: mean(Arr.map(timed, (phase) => phase.transferMs)),
					},
				]
	})
	const sorted = Arr.sort(
		Arr.map(samples, (sample) => sample.durationMs),
		Order.Number,
	)
	return {
		monitorId: httpMonitor().id,
		window,
		points,
		samples,
		samplesTruncated: false,
		samplesFailed: false,
		failedSamples: Arr.filter(samples, (sample) => !sample.ok).reverse(),
		failedSamplesFailed: false,
		windowStartMs: startMs,
		windowEndMs: nowMs,
		checks: samples.length,
		failures: Arr.filter(samples, (sample) => !sample.ok).length,
		p50Ms: quantile(sorted, 0.5),
		p95Ms: quantile(sorted, 0.95),
		p99Ms: quantile(sorted, 0.99),
		phases,
		phasesFailed: false,
	}
}
