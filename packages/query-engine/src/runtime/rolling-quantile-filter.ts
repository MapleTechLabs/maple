import { Array as Arr, Number as Num, Option, pipe, Schema, String as Str } from "effect"

const decimal = Schema.String.check(Schema.isPattern(/^\d+(?:\.\d+)?$/))
const hourText = Schema.String.check(Schema.isPattern(/^\d{1,4}$/))
const sinceHours = hourText.pipe(Schema.decodeTo(Schema.NumberFromString))

// Match the entire comparison. An extra aggregate could depend on the older rows.
// Decode only lower bounds to numbers. The previous window's upper bound
// cannot admit older rows, so validate its spelling but keep it as text.
const ratio = Schema.TemplateLiteral(["SELECT if(prev>=", decimal, ",cur/prev,", decimal, ")"])
const quantile = Schema.TemplateLiteral(["quantileIf(", decimal, ")(Duration/", decimal])
const since = ",Timestamp>=now()-INTERVAL "
const comparison = Schema.TemplateLiteralParser([
	ratio,
	"AS value,samples FROM(SELECT ",
	quantile,
	since,
	sinceHours,
	" HOUR)AS cur,",
	quantile,
	since,
	sinceHours,
	" HOUR AND Timestamp<now()-INTERVAL ",
	hourText,
	" HOUR)AS prev,countIf(Timestamp>=now()-INTERVAL ",
	sinceHours,
	" HOUR)AS samples FROM traces WHERE ServiceName='' AND SpanName='' AND(Timestamp>=now()-INTERVAL ",
	sinceHours,
	" HOUR OR $__timeFilter(Timestamp))AND $__orgFilter)",
])
const decodeComparison = Schema.decodeUnknownOption(comparison)

/** Only called after validating the original alert SQL, before macro expansion. */
export const pruneRollingQuantileFilter = (sql: string, windowSeconds: number): string => {
	if (!Str.includes("quantileIf(")(sql)) return sql
	// Normalize only the matching copy. Never rewrite a macro inside a string.
	const parsed = pipe(
		sql,
		Str.trim,
		Str.replace(/'[^'\\\r\n]*'/g, "''"),
		Str.replace(/\s+/g, " "),
		Str.replace(/ *(>=|[=(),/<-]) */g, "$1"),
		decodeComparison,
	)
	if (Option.isNone(parsed)) return sql
	const bounds = Arr.filter(parsed.value, Num.isNumber)
	if (!Arr.isArrayNonEmpty(bounds)) return sql
	const [aggregates, lookback] = Arr.unappend(bounds)
	if (windowSeconds <= Num.multiply(lookback, 3600) || Arr.some(aggregates, (hours) => hours > lookback))
		return sql
	// The schema puts the final HOUR and time macro after both literals.
	// Slice once so long whitespace runs are never searched from every offset.
	const macro = "$__timeFilter(Timestamp)"
	const hourAt = Str.lastIndexOf("HOUR")(sql)
	const macroAt = Str.lastIndexOf(macro)(sql)
	if (Option.isNone(hourAt) || Option.isNone(macroAt) || macroAt.value <= hourAt.value) return sql
	const before = Str.slice(0, Num.sum(hourAt.value, "HOUR".length))(sql)
	const after = Str.slice(Num.sum(macroAt.value, macro.length))(sql)
	return `${before}${after}`
}
