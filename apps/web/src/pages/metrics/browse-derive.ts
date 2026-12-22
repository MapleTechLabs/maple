import { Number as Num, Array as Arr } from "effect"
import type { SparklinePoint } from "../../queries/metrics"
import type { MetricRow } from "./shared"

// The metrics explorer's paging and grid entries.

export const PAGE_SIZE = 24
/** Catalog rows fetched once; unique metrics are paginated client-side. */
export const CATALOG_LIMIT = 500
/** The table's rows per Load more, and the backend's cap (one extra row detects more). */
export const TABLE_PAGE_SIZE = 100
export const TABLE_MAX_LIMIT = 1000
/** The grid's and the table's footer: flush left under the list, in body type. */
export const FOOTER_CLASS = "justify-start p-0 text-sm"

export interface PreviewEntry {
	readonly metricName: string
	readonly metricType: string
	readonly metricUnit: string
	readonly metricDescription: string
	readonly serviceNames: ReadonlyArray<string>
	/** Every temporality a service reported the metric with. */
	readonly temporalities: MetricRow["temporalities"]
}

export const entryKey = (metricName: string, metricType: string): string => `${metricName}::${metricType}`

/** Per-(metric, service) catalog rows collapsed into one grid entry per metric. */
export const toEntries = (rows: ReadonlyArray<MetricRow>): ReadonlyArray<PreviewEntry> => {
	const byMetric = new Map<string, PreviewEntry>()
	Arr.forEach(rows, (row) => {
		const key = entryKey(row.metricName, row.metricType)
		const existing = byMetric.get(key)
		if (existing !== undefined) {
			byMetric.set(key, {
				...existing,
				serviceNames:
					row.serviceName !== "" && !existing.serviceNames.includes(row.serviceName)
						? [...existing.serviceNames, row.serviceName]
						: existing.serviceNames,
				temporalities: Arr.dedupe([...existing.temporalities, ...row.temporalities]),
			})
			return
		}
		byMetric.set(key, {
			metricName: row.metricName,
			metricType: row.metricType,
			metricUnit: row.metricUnit,
			metricDescription: row.metricDescription,
			serviceNames: row.serviceName === "" ? [] : [row.serviceName],
			temporalities: row.temporalities,
		})
	})
	return [...byMetric.values()]
}

/** The grid footer's total. The read stops at its cap, so a full one never counts every metric. */
export const gridTotal = (rowCount: number, entryCount: number, shown: number) =>
	rowCount < CATALOG_LIMIT
		? { total: entryCount, isCapped: false }
		: // More to mount reads "more available"; with every entry mounted, the footer names the cap.
			{ total: entryCount > shown ? Number.POSITIVE_INFINITY : undefined, isCapped: true }

/** The mounted grid pages: `visiblePages` pages of `PAGE_SIZE` entries. */
export const gridPages = (
	entries: ReadonlyArray<PreviewEntry>,
	visiblePages: number,
): ReadonlyArray<ReadonlyArray<PreviewEntry>> =>
	Array.from(
		{
			length: Math.ceil(
				Num.divideUnsafe(
					Num.ReducerMin.combine(Num.multiply(visiblePages, PAGE_SIZE), entries.length),
					PAGE_SIZE,
				),
			),
		},
		(_, page) =>
			entries.slice(Num.multiply(page, PAGE_SIZE), Num.sum(Num.multiply(page, PAGE_SIZE), PAGE_SIZE)),
	)

export const namesOfType = (
	entries: ReadonlyArray<PreviewEntry>,
	metricType: string,
): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(entries, (entry) => entry.metricType === metricType),
		(entry) => entry.metricName,
	)

/** Counters plot datapoints per interval, everything else the average. */
export const sparklineValues = (
	metricType: string,
	points: ReadonlyArray<SparklinePoint>,
): ReadonlyArray<number> =>
	Arr.map(points, (point) => (metricType === "sum" ? point.dataPointCount : point.avgValue))
