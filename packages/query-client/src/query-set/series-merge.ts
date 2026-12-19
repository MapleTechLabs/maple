/**
 * Turning per-query timeseries results into the flat, chart-ready rows a caller
 * renders: one row per bucket, one column per series.
 *
 * Pure — no Effect, no port, no warehouse. Lifted out of the web app's
 * `query-builder-timeseries` server function unchanged, because the same merge
 * was needed by the MCP widget inspector and would have been copied a third
 * time. The behaviours preserved verbatim here are load-bearing and each is
 * commented at its site.
 */

import type { QueryRunResult, TimeseriesPoint } from "../formula-results"
import { ENGINE_UNGROUPED_GROUP_KEY, isEngineUngroupedKey } from "../group-key"
import { Number as Num, DateTime, Option, Array as Arr, Record as Rec, String as Str } from "effect"

/** A point carries data when its `series` map is non-empty. */
export function hasAnySeriesData(points: ReadonlyArray<TimeseriesPoint>): boolean {
	return Arr.some(points, (point) => Rec.keys(point.series).length > 0)
}

export function countSuccessfulQuerySeries(results: ReadonlyArray<QueryRunResult>): number {
	return Arr.filter(results, (result) => result.status === "success" && hasAnySeriesData(result.data))
		.length
}

/**
 * Ids of queries and formulas whose series must not be plotted.
 *
 * `hidden` means "feed the formulas, don't draw me" — a hidden query still runs, because the
 * formula that references it needs its numbers. The query-builder UI has always honored the flag
 * (`widget-builder-utils`) but this data source did not, so a saved widget built on a hidden
 * numerator/denominator plotted its raw operands next to the formula. On a ratio widget that also
 * means raw counts rendered with the ratio's unit — the Cloudflare cache-hit chart drew
 * "416849856400.0%" beside its real 0–1 hit rate.
 */
export function collectHiddenResultIds(input: {
	queries: ReadonlyArray<{ id: string; hidden?: boolean | undefined }>
	formulas?: ReadonlyArray<{ id: string; hidden?: boolean | undefined }> | undefined
}): Set<string> {
	return new Set([
		...Arr.map(
			Arr.filter(input.queries, (query) => query.hidden === true),
			(query) => query.id,
		),
		...Arr.map(
			Arr.filter(input.formulas ?? [], (formula) => formula.hidden === true),
			(formula) => formula.id,
		),
	])
}

/** The label each query/formula draws under: its legend if set, else its name. */
export function toDisplayNameById(
	entries: ReadonlyArray<{ id: string; name: string; legend?: string | undefined }>,
): Map<string, string> {
	const map = new Map<string, string>()

	for (const entry of entries) {
		const trimmedLegend = Str.trim(entry.legend ?? "")
		map.set(entry.id, trimmedLegend || entry.name)
	}

	return map
}

/**
 * How one (query, group) pair names its series, and the key it is stable under
 * across the current and previous comparison windows.
 *
 * The `stableGroupKey` is what lets `appendPercentChangeSeries` pair a series
 * with its own shifted counterpart — matching on the *label* would fail the
 * moment the label got a ` (prev)` suffix or a `(2)` disambiguator.
 */
export function toSeriesDescriptor(
	result: QueryRunResult,
	displayName: string,
	rawGroupName: string,
	singleQuery: boolean,
): {
	stableGroupKey: string
	seriesLabel: string
} {
	const normalizedGroupName = Str.trim(rawGroupName) || "unnamed"
	const isAllGroup = !result.grouped && isEngineUngroupedKey(normalizedGroupName)
	const isFormulaSelfNamed = result.source === "formula" && normalizedGroupName === displayName

	if (isAllGroup || isFormulaSelfNamed) {
		return {
			stableGroupKey: ENGINE_UNGROUPED_GROUP_KEY,
			seriesLabel: Str.trim(displayName) || "unnamed",
		}
	}

	return {
		// Trimming is for display only. Distinct warehouse groups can share a label.
		stableGroupKey: rawGroupName,
		seriesLabel: singleQuery ? normalizedGroupName : `${displayName}: ${normalizedGroupName}`,
	}
}

export interface MergedSeries {
	rowsByBucket: Map<string, Record<string, string | number>>
	seriesNameByStableKey: Map<string, string>
	seriesNames: string[]
}

// Series and metadata share the same row. Current, previous and derived columns
// must claim distinct keys, even when a group already looks like a generated name.
const claimSeriesName = (used: Set<string>, base: string): string => {
	let name = base
	let suffix = 2
	while (name === "bucket" || name === "partial" || name === "__proto__" || used.has(name)) {
		name = `${base} (${suffix})`
		suffix = Num.increment(suffix)
	}
	used.add(name)
	return name
}

/**
 * Fold N successful query results into bucket-keyed rows.
 *
 * `options.usedSeriesNames` is a MUTABLE set the caller owns, and passing the
 * same one across two calls is how the previous-period window avoids colliding
 * with the current window's names. That makes this call ORDER-DEPENDENT: the
 * current window must be merged before the previous one, or the ` (prev)` series
 * would claim the unsuffixed names first.
 */
export function mergeQueryRunResults(
	results: ReadonlyArray<QueryRunResult>,
	displayNameById: Map<string, string>,
	options?: {
		seriesSuffix?: string
		usedSeriesNames?: Set<string>
	},
): MergedSeries {
	const rowsByBucket = new Map<string, Record<string, string | number>>()
	const usedSeriesNames = options?.usedSeriesNames ?? new Set<string>()
	const seriesNameByStableKey = new Map<string, string>()
	const seriesNames: string[] = []
	const suffix = options?.seriesSuffix ?? ""

	// A single plotted query labels its series by group name alone; two or more
	// prefix the query's display name, or "500" from one query and "500" from
	// another would collide into one column.
	const successfulResultCount = Arr.filter(
		results,
		(r) => r.status === "success" && r.data.length > 0 && hasAnySeriesData(r.data),
	).length
	const singleQuery = successfulResultCount <= 1

	for (const result of results) {
		if (result.status !== "success") {
			continue
		}

		if (result.data.length === 0 || !hasAnySeriesData(result.data)) {
			continue
		}

		const preferredName = displayNameById.get(result.queryId) ?? result.queryName
		const querySeriesNames: string[] = []

		for (const point of result.data) {
			const row = rowsByBucket.get(point.bucket) ?? { bucket: point.bucket }
			if (Rec.keys(point.series).length > 0) {
				for (const [groupName, rawValue] of Rec.toEntries(point.series)) {
					const value = typeof rawValue === "number" ? rawValue : Number(rawValue)
					if (!Number.isFinite(value)) {
						continue
					}

					const descriptor = toSeriesDescriptor(result, preferredName, groupName, singleQuery)
					// The ID and group name can both contain "::". Prefixing the ID's
					// length keeps their boundary unambiguous in both periods.
					const stableKey = `${result.queryId.length}:${result.queryId}${descriptor.stableGroupKey}`
					let seriesName = seriesNameByStableKey.get(stableKey)

					if (seriesName === undefined) {
						seriesName = claimSeriesName(usedSeriesNames, `${descriptor.seriesLabel}${suffix}`)
						seriesNameByStableKey.set(stableKey, seriesName)
						seriesNames.push(seriesName)
						querySeriesNames.push(seriesName)
					}

					row[seriesName] = value
				}
			}
			rowsByBucket.set(point.bucket, row)
		}

		// Fill absent groups only on this query's own grid. Another query may
		// have a finer interval, and a skipped formula has no numeric value.
		if (result.source === "formula") continue
		for (const point of result.data) {
			const row = rowsByBucket.get(point.bucket)
			if (row === undefined) continue
			for (const seriesName of querySeriesNames) {
				if (typeof row[seriesName] !== "number") row[seriesName] = 0
			}
		}
	}

	return {
		rowsByBucket,
		seriesNameByStableKey,
		seriesNames,
	}
}

/** Keep the fill policy of each window. A bucket outside the other window
 * has no comparison value, even when that window contains counts. */
export function combineRows(
	mergedSets: ReadonlyArray<{
		rowsByBucket: Map<string, Record<string, string | number>>
		seriesNames: string[]
	}>,
): Array<Record<string, string | number>> {
	const rowsByBucket = new Map<string, Record<string, string | number>>()

	for (const merged of mergedSets) {
		for (const [bucket, row] of merged.rowsByBucket.entries()) {
			const existing = rowsByBucket.get(bucket) ?? { bucket }
			rowsByBucket.set(bucket, { ...existing, ...row })
		}
	}

	return Array.from(rowsByBucket.values()).sort((left, right) =>
		Str.localeCompare(String(right.bucket))(String(left.bucket)),
	)
}

function shiftBucket(bucket: string, offsetMs: number): string {
	const parsed = Option.getOrUndefined(DateTime.make(bucket))?.epochMilliseconds ?? Number.NaN
	if (Number.isNaN(parsed)) {
		return bucket
	}

	return DateTime.formatIso(DateTime.makeUnsafe(Num.sum(parsed, offsetMs)))
}

/** Move a previous-period result forward onto the current window's buckets. */
export function shiftResultPoints(
	points: ReadonlyArray<TimeseriesPoint>,
	offsetMs: number,
): TimeseriesPoint[] {
	return Arr.map(points, (point) => ({
		bucket: shiftBucket(point.bucket, offsetMs),
		series: { ...point.series },
	}))
}

export function shiftRunResults(results: ReadonlyArray<QueryRunResult>, shiftMs: number): QueryRunResult[] {
	return Arr.map(results, (result) => ({
		...result,
		data: shiftResultPoints(result.data, shiftMs),
	}))
}

/** Append a `(%Δ)` series for every series that has a previous-period twin. */
export function appendPercentChangeSeries(
	rows: ReadonlyArray<Record<string, string | number>>,
	currentSeriesByStableKey: Map<string, string>,
	previousSeriesByStableKey: Map<string, string>,
): void {
	const usedSeriesNames = new Set([
		...currentSeriesByStableKey.values(),
		...previousSeriesByStableKey.values(),
	])
	for (const [stableKey, currentSeriesName] of currentSeriesByStableKey.entries()) {
		const previousSeriesName = previousSeriesByStableKey.get(stableKey)
		if (previousSeriesName === undefined) {
			continue
		}

		const deltaSeriesName = claimSeriesName(usedSeriesNames, `${currentSeriesName} (%Δ)`)
		for (const row of rows) {
			const currentValue = row[currentSeriesName]
			const previousValue = row[previousSeriesName]
			if (typeof currentValue !== "number" || !Number.isFinite(currentValue)) continue
			if (typeof previousValue !== "number" || !Number.isFinite(previousValue)) continue

			// prev=0 & cur=0 is genuinely "unchanged"; prev=0 & cur>0 has no
			// meaningful percent — omit the point (gap) instead of fabricating 0%.
			if (previousValue === 0) {
				if (currentValue === 0) row[deltaSeriesName] = 0
				continue
			}
			row[deltaSeriesName] = Num.multiply(
				Num.divideUnsafe(Num.subtract(currentValue, previousValue), Math.abs(previousValue)),
				100,
			)
		}
	}
}
