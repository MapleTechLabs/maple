import { abs, floor, sin } from "@maple/math"
import { Number as Num, DateTime, Array as Arr } from "effect"
/**
 * Stub buckets for LiveLogsVolumeChart. 60 five-minute buckets ending now,
 * with severity-stacked counts. The shape tells a story: quiet baseline →
 * warn cluster around bucket 40 → small error blip at 50 → recover.
 */

export type LogBucket = {
	bucket: string
	INFO: number
	DEBUG: number
	WARN: number
	ERROR: number
}

const NOW = Date.UTC(2026, 4, 3, 12, 0, 0) // 2026-05-03T12:00 UTC, deterministic
const BUCKET_MS = Num.multiply(Num.multiply(5, 60), 1000)
const COUNT = 60

function pseudoRandom(seed: number): number {
	const x = Num.multiply(sin(Num.sum(Num.multiply(seed, 9301), 49297)), 233280)
	return Num.subtract(x, floor(x))
}

function generateBuckets(): LogBucket[] {
	const out: LogBucket[] = []
	for (let i = 0; i < COUNT; i = Num.increment(i)) {
		const t = DateTime.toDateUtc(
			DateTime.makeUnsafe(
				Num.subtract(NOW, Num.multiply(Num.subtract(Num.decrement(COUNT), i), BUCKET_MS)),
			),
		)
		const noise = pseudoRandom(Num.increment(i))

		const info = Num.round(Num.sum(Num.sum(140, Num.multiply(noise, 50)), i > 38 && i < 46 ? 30 : 0), 0)
		const debug = Num.round(Num.sum(45, Num.multiply(noise, 18)), 0)
		const warn = Num.round(
			Num.sum(
				Num.sum(6, Num.multiply(noise, 4)),
				i >= 38 && i <= 46
					? Num.ReducerMax.combine(0, Num.subtract(70, Num.multiply(abs(Num.subtract(42, i)), 14)))
					: 0,
			),
			0,
		)
		const error = Num.round(
			i >= 48 && i <= 52
				? Num.sum(
						Num.ReducerMax.combine(
							0,
							Num.subtract(22, Num.multiply(abs(Num.subtract(50, i)), 6)),
						),
						Num.multiply(noise, 3),
					)
				: Num.multiply(noise, 2),
			0,
		)

		out.push({
			bucket: t.toISOString(),
			INFO: info,
			DEBUG: debug,
			WARN: warn,
			ERROR: error,
		})
	}
	return out
}

export const stubBuckets = generateBuckets()

export function totalCount(buckets: LogBucket[]): number {
	return Arr.reduce(buckets, 0, (sum, b) =>
		Num.sum(Num.sum(Num.sum(Num.sum(sum, b.INFO), b.DEBUG), b.WARN), b.ERROR),
	)
}

export function formatNumber(num: number): string {
	if (num >= 1_000_000) return `${Num.divideUnsafe(num, 1_000_000).toFixed(1)}M`
	if (num >= 1_000) return `${Num.divideUnsafe(num, 1_000).toFixed(1)}K`
	return num.toLocaleString()
}
