// Top-N series cap for group-by timeseries queries
//
// High-cardinality group-by time charts can return hundreds of thousands of
// series — only a handful are ever drawn, but every series is still fetched,
// JSON-parsed, and zero-filled into a dense buckets×series matrix client-side,
// OOMing the browser tab. When a per-chart `seriesLimit` is set on a group-by
// query, `finalizeTimeseries` ranks the aggregated rows with window functions
// and restricts the result to the N groups with the largest value across all
// buckets, so the long tail is never fetched.
//
// The cap is opt-in: when `seriesLimit` is unset (or the query has no real
// group-by), the inner query is returned unchanged.

import * as CH from "@maple-dev/effect-orm/expr"
import { fromQuery, type CHQuery } from "@maple-dev/effect-orm/clickhouse"
import type { ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import { dateTime, param, uint64 } from "@maple-dev/effect-orm/clickhouse"
import { Array as Arr, Record as Rec, type DateTime } from "effect"
import { asDateTime64 } from "../tables"

function hasRealGroupBy(groupBy: readonly string[] | undefined): boolean {
	return !!groupBy && Arr.some(groupBy, (key) => key !== "none")
}

export interface FinalizeTimeseriesParams {
	/** Top-N series cap. When unset / < 1, no cap is applied. */
	seriesLimit?: number | undefined
	/** The query's group-by dimensions; the cap only applies to real group-bys. */
	groupBy?: readonly string[] | undefined
}

/**
 * Formats the inner timeseries query as JSON, capping it to the top-N series
 * when `seriesLimit` is set on a group-by query. A capped chart is half-open: a
 * bucket that starts at `endTime` is dropped before ranking, so it cannot win the cap.
 *
 * @param inner          the inner timeseries query, WITHOUT a trailing `.format()`
 * @param outputColumns  synthetic column defs matching the inner query's output
 *                       (must include `bucket`, `groupName`, and `rankColumn`)
 * @param rankColumn     the output column to rank groups by (descending max)
 */
export function finalizeTimeseries<Output extends Record<string, unknown>>(
	inner: CHQuery<ColumnDefs, Output, Record<string, ColumnDefs>>,
	outputColumns: ColumnDefs,
	rankColumn: string,
	params: FinalizeTimeseriesParams,
): CHQuery<ColumnDefs, Output, Record<string, ColumnDefs>> {
	const limit = params.seriesLimit
	if (limit == null || !Number.isFinite(limit) || limit < 1 || !hasRealGroupBy(params.groupBy)) {
		return inner.format("JSON")
	}

	// Typed from `outputColumns`, which is the whole reason the caller passes
	// them: the cap re-selects the inner query's columns by name, and an untyped
	// passthrough would drop every one of their schemas — taking the series-capped
	// shape of a timeseries from "decodes" to "decodes nothing" while the
	// uncapped shape of the same query still decoded.
	const passthrough: Record<string, CH.Expr<unknown>> = {}
	for (const [key, columnType] of Rec.toEntries(outputColumns)) {
		passthrough[key] = CH.dynamicColumn(key, columnType)
	}

	const groupName = CH.dynamicColumn("groupName", outputColumns.groupName)
	// A CTE referenced by both a top-groups subquery and the result query repeats
	// the base scan in ClickHouse. Windows rank the already aggregated buckets
	// while reading the tenant-scoped inner query once.
	// Read back by name through `outputColumns`, so the inner query's own output
	// type is not needed past this point.
	const base: CHQuery<ColumnDefs, Record<string, unknown>, Record<string, ColumnDefs>> = inner.orderBy()
	const peaks = fromQuery(base, "__series_base")
		.select(() => ({
			...passthrough,
			__series_peak: CH.over(
				CH.max_(CH.dynamicColumn<number>(rankColumn, outputColumns[rankColumn])),
				CH.windowSpec({ partitionBy: [groupName] }),
			),
		}))
		.where(() => [
			CH.dynamicColumn<DateTime.Utc>("bucket", dateTime).lt(asDateTime64(param.dateTime("endTime"))),
		])
	const ranked = fromQuery(peaks, "__series_peaks").select(() => ({
		...passthrough,
		// All buckets of one group have the same rank. The group-name tie break
		// keeps the cap at N groups even when multiple groups share a peak.
		__series_rank: CH.over(
			CH.rawExpr("dense_rank()", uint64),
			CH.windowSpec({
				orderBy: [
					[CH.dynamicColumn<number>("__series_peak"), "desc"],
					[groupName, "asc"],
				],
			}),
		),
	}))
	const capped = fromQuery(ranked, "__series_ranked")
		.select(() => passthrough)
		.where(() => [CH.dynamicColumn<number>("__series_rank", uint64).lte(Math.floor(limit))])
		.orderBy(["bucket", "asc"], ["groupName", "asc"])
		.format("JSON")

	return capped as CHQuery<ColumnDefs, Output, Record<string, ColumnDefs>>
}
