import { String as Str } from "effect"

/**
 * Every spelling a severity *level* reaches the warehouse as. Effect's logger writes Title Case
 * (`Error`), the OTel SDKs upper-case (`ERROR`), pino-style shims lower-case — so `severity: "ERROR"`
 * matched none of Maple's own services. Exact values (kept as `IN`) preserve the sorting-key prefix
 * on `logs_aggregates_hourly`, which `upper(SeverityText)` would not.
 */
export function severitySpellings(level: string): readonly string[] {
	const trimmed = Str.trim(level)
	if (trimmed === "") return []
	const upper = Str.toUpperCase(trimmed)
	const lower = Str.toLowerCase(trimmed)
	const title = `${Str.slice(0, 1)(upper)}${Str.slice(1)(lower)}`
	return [...new Set([upper, title, lower])]
}
