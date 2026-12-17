// The Overview's Runtime card as plain data: which state it is in and what each tile reads.
import { formatDuration, formatNumber } from "@maple/domain/format"
import { RUNTIMES } from "@maple/domain/runtime-metrics"
import { formatBytes, formatBytesPerSecond, formatPercent, formatRate } from "@maple/ui/lib/format"
import { Array as Arr, Number as Num } from "effect"
import type { RuntimeMetrics, RuntimeSeries } from "./data"

export interface RuntimeTile {
	readonly id: string
	readonly label: string
	/** What the number covers, with the metric it is read from. */
	readonly hint: string
	readonly value: string
	readonly subline: string
	readonly spark: ReadonlyArray<number>
}

interface RuntimeCardBase {
	/** "Node.js 22.11.0", or the runtime alone when its spans name no single version. */
	readonly scope: string
	/** The dashboard template that charts the runtime in full. */
	readonly templateId: string
}

export type RuntimeCard =
	| (RuntimeCardBase & { readonly kind: "series"; readonly tiles: ReadonlyArray<RuntimeTile> })
	/** A known runtime that sends no runtime metrics: one line saying what would send them. */
	| (RuntimeCardBase & { readonly kind: "on-ramp"; readonly onRamp: string })
	/** The service sends a metric the card charts, and none has a point in this window. */
	| (RuntimeCardBase & { readonly kind: "quiet" })
	/** The service sends runtime metrics, none of them one the card reads a series from. */
	| (RuntimeCardBase & { readonly kind: "uncharted" })

const FORMAT = {
	bytes: formatBytes,
	seconds: (value) => formatDuration(Num.multiply(value, 1000)),
	count: (value) => formatNumber(Num.round(value, 0)),
	ratio: formatPercent,
	bytes_per_second: formatBytesPerSecond,
	per_second: (value) => `${formatRate(value)}/s`,
} satisfies Record<RuntimeSeries["unit"], (value: number) => string>

const tileOf = (series: RuntimeSeries): RuntimeTile => {
	const values = Arr.map(series.points, (point) => point.value)
	const format = FORMAT[series.unit]
	const peak = Num.ReducerMax.combineAll(values)
	const base = {
		id: series.id,
		label: series.label,
		hint: `${series.hint} Read from ${series.metricName}.`,
		spark: values,
	}
	// A worst-case series leads with its worst, a rate with its average (the last bucket of a
	// rate is still filling), and a level with where it stands now.
	if (series.aggregation === "max")
		return { ...base, value: format(peak), subline: "longest in this window" }
	// An estimate from buckets is not a longest: the label says which percentile.
	if (series.aggregation === "p99")
		return { ...base, value: format(peak), subline: "highest in this window" }
	if (series.aggregation === "rate") {
		const mean = Num.divideUnsafe(Num.sumAll(values), values.length)
		return { ...base, value: format(mean), subline: `peak ${format(peak)}` }
	}
	return {
		...base,
		value: format(values[Num.decrement(values.length)] ?? 0),
		subline: `peak ${format(peak)}`,
	}
}

/** Null while the first read is out, when it failed, and for a service whose runtime is unknown. */
export const runtimeCardOf = (read: RuntimeMetrics | undefined): RuntimeCard | null => {
	if (read === undefined || read === null) return null
	const info = RUNTIMES[read.runtime]
	const base = {
		scope: read.version === "" ? info.label : `${info.label} ${read.version}`,
		templateId: info.templateId,
	}
	const series = Arr.filter(read.series, (entry) => entry.points.length > 0)
	if (series.length > 0) return { ...base, kind: "series", tiles: Arr.map(series, tileOf) }
	// Telling a service that already reports to install the instrumentation would be wrong.
	if (read.reports === "none") return { ...base, kind: "on-ramp", onRamp: info.onRamp }
	return { ...base, kind: read.reports === "charted" ? "quiet" : "uncharted" }
}
