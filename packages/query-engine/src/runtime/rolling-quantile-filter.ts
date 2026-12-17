import { Array as Arr, Number as Num, String as Str } from "effect"

// Match the full comparison, including every aggregate. A wider dashboard window
// may admit older spans through the OR, but none can enter these three states.
// Keep quantileIf, its input arithmetic, sampling and the server's now() intact.
const number = String.raw`\d+(?:\.\d+)?`
const since = String.raw`Timestamp\s*>=\s*now\(\)\s*-\s*INTERVAL\s+(\d{1,4})\s+HOUR`
const quantile = String.raw`quantileIf\(${number}\)\(Duration\s*\/\s*${number}\s*,\s*${since}`
const comparison = new RegExp(
	Arr.join(
		[
			String.raw`^\s*SELECT\s+if\(prev\s*>=\s*${number}\s*,\s*cur\s*\/\s*prev\s*,\s*${number}\)\s+AS\s+value\s*,\s*samples\s+FROM\s*\(\s*SELECT\s+`,
			String.raw`${quantile}\)\s+AS\s+cur\s*,\s*${quantile}\s+AND\s+Timestamp\s*<\s*now\(\)\s*-\s*INTERVAL\s+\d{1,4}\s+HOUR\)\s+AS\s+prev\s*,\s*`,
			String.raw`countIf\(${since}\)\s+AS\s+samples\s+FROM\s+traces\s+WHERE\s+ServiceName\s*=\s*'[^'\\\r\n]*'\s+AND\s+SpanName\s*=\s*'[^'\\\r\n]*'\s+AND\s+`,
			String.raw`\(\s*${since}(\s+OR\s+\$__timeFilter\(Timestamp\))\s*\)\s+AND\s+\$__orgFilter\s*\)\s*$`,
		],
		"",
	),
)

/** Only called after validating the original alert SQL, before macro expansion. */
export const pruneRollingQuantileFilter = (sql: string, windowSeconds: number): string => {
	const match = comparison.exec(sql)
	if (!match) return sql
	const [, current, previous, samples, lookback, redundant] = match
	if (
		redundant === undefined ||
		windowSeconds <= Num.multiply(Number(lookback), 3600) ||
		!(Number(lookback) >= Num.ReducerMax.combineAll([Number(current), Number(previous), Number(samples)]))
	)
		return sql
	// The matched suffix is after both string literals, which can contain macro text.
	const at = Str.lastIndexOf(redundant)(sql)
	return at._tag === "None"
		? sql
		: `${Str.slice(0, at.value)(sql)}${Str.slice(Num.sum(at.value, redundant.length))(sql)}`
}
