import { transformRows as transformRowsWith, type TransformedPoint } from "../lib/infra-chart-units"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Array as Arr, Number as Num, Order, String as Str } from "effect"
import { hiddenNamesIn } from "./chart"

// What `InfraMetricChart`'s callers read besides `chart-units`: the long-form pivot, colours,
// semantic infra state ordering/normalization, and the tokens they resolve.

export {
	type ChartUnit,
	chartBucketSeconds,
	formatValueWithUnit,
	UNNAMED_SERIES_KEY,
} from "../lib/infra-chart-units"

export type InfraPoint = TransformedPoint

export type LongRow = Readonly<{ bucket: string; attributeValue: string; value: number }>

/**
 * Curated semantic tokens for well-known infra series (CPU modes, memory states, network
 * directions, block I/O). Every token keeps its hue identity in both dark and light themes and
 * stays well separated from its stacked neighbours.
 */
const INFRA_STATE_COLORS = new Map<string, string>([
	// CPU utilization modes
	["user", "var(--chart-p50)"],
	["busy", "var(--chart-p50)"],
	["system", "var(--chart-p95)"],
	["iowait", "var(--chart-throughput)"],
	["wait", "var(--chart-throughput)"],
	["steal", "var(--chart-error)"],
	["nice", "var(--chart-tok-cache-read)"],
	["irq", "var(--chart-p99)"],
	["interrupt", "var(--chart-p99)"],
	["softirq", "var(--chart-apdex)"],
	// Memory utilization states
	["used", "var(--chart-p50)"],
	["active", "var(--chart-p50)"],
	["wired", "var(--chart-throughput)"],
	["buffered", "var(--chart-tok-cache-read)"],
	["cached", "var(--chart-apdex)"],
	["slab_unreclaimable", "var(--chart-p95)"],
	["slab_reclaimable", "var(--chart-apdex)"],
	["inactive", "var(--muted-foreground)"],
	// Network I/O directions
	["receive", "var(--chart-apdex)"],
	["in", "var(--chart-apdex)"],
	["rx", "var(--chart-apdex)"],
	["transmit", "var(--chart-p50)"],
	["out", "var(--chart-p50)"],
	["tx", "var(--chart-p50)"],
	// Block / disk I/O
	["read", "var(--chart-p50)"],
	["write", "var(--chart-p95)"],
])

/**
 * Canonical bottom-to-top stacking order for well-known infra series so the primary workload sits
 * cleanly on the baseline (`user` CPU, `used` memory) regardless of ClickHouse row arrival order.
 */
const INFRA_STATE_ORDER = new Map<string, number>([
	// CPU modes (bottom → top)
	["user", 10],
	["busy", 11],
	["system", 20],
	["nice", 30],
	["iowait", 40],
	["wait", 41],
	["irq", 50],
	["interrupt", 51],
	["softirq", 60],
	["steal", 70],
	// Memory states (bottom → top)
	["used", 10],
	["wired", 20],
	["active", 25],
	["buffered", 30],
	["cached", 40],
	["slab_unreclaimable", 50],
	["slab_reclaimable", 55],
	["inactive", 60],
	// Network / Disk I/O
	["receive", 10],
	["in", 10],
	["rx", 10],
	["transmit", 20],
	["out", 20],
	["tx", 20],
	["read", 10],
	["write", 20],
])

const stateRank = (name: string): number | undefined => INFRA_STATE_ORDER.get(Str.toLowerCase(Str.trim(name)))

/** Order known infra states canonically (bottom-to-top) while keeping unknown series in original order. */
export const orderInfraSeries = (series: ReadonlyArray<string>): ReadonlyArray<string> => {
	const hasKnown = Arr.some(series, (name) => stateRank(name) !== undefined)
	if (!hasKnown) return series
	const indexed = Arr.map(series, (name, index) => ({
		name,
		rank: stateRank(name) ?? 1_000,
		index,
	}))
	const order = Order.combine(
		Order.mapInput(Order.Number, (entry: (typeof indexed)[number]) => entry.rank),
		Order.mapInput(Order.Number, (entry: (typeof indexed)[number]) => entry.index),
	)
	return Arr.map(Arr.sort(indexed, order), (entry) => entry.name)
}

/**
 * Normalize raw host CPU or memory state rows for stacked utilization charts:
 * - CPU: drop `idle` (which otherwise pins every host to a flat 100% wall above the 80% threshold).
 *   If a host emitted `idle` alone, synthesize `busy = max(0, 1 - idle)`.
 * - Memory: drop `free` (same 100% wall) and drop `slab_reclaimable` whenever `cached` is present
 *   (Linux `cached` already includes `slab_reclaimable`, so stacking both double-counts and distorts
 *   the stack). If a host emitted `free` alone, synthesize `used = max(0, 1 - free)`.
 */
export const normalizeHostSeriesRows = (
	kind: "cpu" | "memory",
	rows: ReadonlyArray<LongRow>,
): ReadonlyArray<LongRow> => {
	if (rows.length === 0) return rows
	if (kind === "cpu") {
		const active = Arr.filter(rows, (row) => Str.toLowerCase(Str.trim(row.attributeValue)) !== "idle")
		if (active.length > 0) return active
		return Arr.map(rows, (row) => ({
			bucket: row.bucket,
			attributeValue: "busy",
			value: Number.isFinite(row.value)
				? Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, Num.subtract(1, row.value)))
				: row.value,
		}))
	}
	const hasCached = Arr.some(rows, (row) => Str.toLowerCase(Str.trim(row.attributeValue)) === "cached")
	const active = Arr.filter(rows, (row) => {
		const state = Str.toLowerCase(Str.trim(row.attributeValue))
		if (state === "free") return false
		if (hasCached && state === "slab_reclaimable") return false
		return true
	})
	if (active.length > 0) return active
	return Arr.map(rows, (row) => ({
		bucket: row.bucket,
		attributeValue: "used",
		value: Number.isFinite(row.value)
			? Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, Num.subtract(1, row.value)))
			: row.value,
	}))
}

/** `transformRows`: long-form rows pivoted into one point per bucket, keyed by canonically ordered series. */
export const transformRows = (rows: ReadonlyArray<LongRow>) => {
	const transformed = transformRowsWith(rows, () => "")
	return { data: transformed.data, series: orderInfraSeries(transformed.series) }
}

/** Every series' colour token: curated infra states first, then semantic names and stable identity hash. */
export const seriesColorTokens = (series: ReadonlyArray<string>): ReadonlyMap<string, string> => {
	const resolved = new Map<string, string>()
	const rest: Array<string> = []
	for (const name of series) {
		const infraToken = INFRA_STATE_COLORS.get(Str.toLowerCase(Str.trim(name)))
		if (infraToken !== undefined) {
			resolved.set(name, infraToken)
		} else {
			rest.push(name)
		}
	}
	if (rest.length > 0) {
		for (const [name, color] of resolveSeriesColors(rest)) {
			resolved.set(name, color)
		}
	}
	return resolved
}

export interface InfraSeriesSummary {
	/** Latest bucket reading (sum of all series when stacked, else peak series at latest bucket). */
	readonly latest: number | null
	/** Mean across buckets with data. */
	readonly avg: number | null
	/** Peak across buckets with data. */
	readonly peak: number | null
}

export interface InfraBucketValue {
	readonly bucket: string
	readonly ms: number
	readonly value: number
}

/**
 * Per-bucket aggregate series value in chronological order (sum of visible series when stacked,
 * else peak visible series at that bucket). Shared by left-rail summaries and synced cursor readouts.
 */
export const infraSeriesBucketValues = (
	rows: ReadonlyArray<LongRow>,
	stacked: boolean,
	hiddenKeys: ReadonlyArray<string> = [],
): ReadonlyArray<InfraBucketValue> => {
	const { data, series } = transformRows(rows)
	if (data.length === 0 || series.length === 0) return []
	const effectiveHidden = hiddenNamesIn(hiddenKeys, series)
	const hidden = effectiveHidden.length === 0 ? null : new Set(effectiveHidden)
	const visible = hidden === null ? series : Arr.filter(series, (name) => !hidden.has(name))
	if (visible.length === 0) return []
	const points: Array<InfraBucketValue> = []
	for (const point of data) {
		let sum = 0
		let max = Number.NEGATIVE_INFINITY
		let count = 0
		for (const name of visible) {
			const value = point[name]
			if (typeof value === "number" && Number.isFinite(value)) {
				sum = Num.sum(sum, value)
				if (value > max) max = value
				count = Num.increment(count)
			}
		}
		if (count > 0) {
			const ms = toEpochMs(point.bucket)
			if (Number.isFinite(ms)) points.push({ bucket: point.bucket, ms, value: stacked ? sum : max })
		}
	}
	return points
}

/** Window summary (latest, avg, peak) from pre-aggregated bucket values. */
export const summarizeInfraBuckets = (points: ReadonlyArray<InfraBucketValue>): InfraSeriesSummary => {
	if (points.length === 0) return { latest: null, avg: null, peak: null }
	const values = Arr.map(points, (point) => point.value)
	const total = Arr.reduce(values, 0, Num.sum)
	return {
		latest: values.at(-1) ?? null,
		avg: Num.divideUnsafe(total, values.length),
		peak: Num.ReducerMax.combineAll(values),
	}
}

/** Window summary (latest, avg, peak) for one infra signal strip's left rail. */
export const summarizeInfraSeries = (
	rows: ReadonlyArray<LongRow>,
	stacked: boolean,
	hiddenKeys: ReadonlyArray<string> = [],
): InfraSeriesSummary => summarizeInfraBuckets(infraSeriesBucketValues(rows, stacked, hiddenKeys))

/** Tokens `resolveSeriesColors`, infra state palettes, and the chart chrome can name, resolved once per theme. */
export const INFRA_CHART_TOKENS: ReadonlyArray<string> = [
	"--border",
	"--background",
	"--foreground",
	"--destructive",
	"--chart-1",
	"--chart-2",
	"--chart-3",
	"--chart-4",
	"--chart-5",
	"--chart-p50",
	"--chart-p95",
	"--chart-p99",
	"--chart-error",
	"--chart-throughput",
	"--chart-apdex",
	"--chart-tok-cache-read",
	"--severity-info",
	"--severity-warn",
	"--severity-error",
	"--muted-foreground",
	"--color-severity-trace",
	"--color-severity-debug",
	"--color-severity-info",
	"--color-severity-warn",
	"--color-severity-error",
	"--color-severity-fatal",
	"--color-muted-foreground",
]

/** Buckets with no finite value for any series plot nothing, so they count as empty too. */
export const hasPlottableValue = (rows: ReadonlyArray<LongRow>): boolean =>
	Arr.some(rows, (row) => Number.isFinite(row.value))
