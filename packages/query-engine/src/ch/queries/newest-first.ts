// The lower time bound for "newest N rows" scans.
//
// `traces` and `logs` cannot serve `ORDER BY Timestamp DESC LIMIT N` from their sort key, so a
// cutoff scan reads every row in the window to return one page. Recent slices nearly always hold
// the page already. Each probe below stops at its Nth match, and the scan starts at the narrowest
// slice that holds N, falling back to the whole window.

import { Array as Arr, DateTime } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import type { CHQuery, ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import { param, subqueryExpr } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { asDateTime64, utcDateTime64Literal } from "../tables"

/** Fractions of the window to try, narrowest first: 5 minutes and 1 hour of a day. */
const PROBE_FRACTIONS = [288, 24] as const

/**
 * The newest instant that provably has `rows` matches at or after it, else the window start.
 * `probe` selects the scan's own matches at or after an instant, cursor included: a match the scan
 * would drop must not count. `end` is the newest instant the scan can return.
 */
export function newestRowsFloor(options: {
	readonly rows: number
	readonly end?: CH.Expr<DateTime.Utc> | DateTime.Utc | undefined
	readonly probe: (from: CH.Expr<DateTime.Utc>) => CHQuery<ColumnDefs, { readonly hit: number }>
}): CH.Expr<DateTime.Utc> {
	const start = asDateTime64(param.dateTime("startTime"))
	const newest = options.end ?? param.dateTime("endTime")
	const end = asDateTime64(DateTime.isDateTime(newest) ? utcDateTime64Literal(newest) : newest)
	const seconds = CH.compileTypedFnCall("dateDiff", T.int64.schema, CH.lit("second"), start, end)
	const probes = Arr.map(PROBE_FRACTIONS, (fraction) => {
		const from = CH.intervalSub(end, CH.intDiv(seconds, fraction))
		const found = subqueryExpr(
			options.probe(from).limit(options.rows),
			T.uint64,
			(sql) => `(SELECT count() FROM (${sql}))`,
		)
		return [found.gte(options.rows), from] as const
	})
	return CH.multiIf(probes, start)
}
