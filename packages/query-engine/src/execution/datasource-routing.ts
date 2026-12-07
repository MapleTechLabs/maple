import { Array as Arr, Option } from "effect"
import { maskLiteralsAndComments } from "@maple-dev/effect-orm/sql"

/**
 * Datasources that are written via `ingest` (hard-pinned to the managed
 * Tinybird pipeline) and have NO per-org materialization — they simply do not
 * exist (or stay empty) in a BYO ClickHouse. Reads of these tables must route
 * with purpose "ingest" (declare `.route("ingest")` at the query definition).
 *
 * The executor uses this list as a safety net: a read that resolves to an
 * org-BYO backend while referencing one of these tables would silently return
 * empty rows, so it logs a warning instead of failing quietly.
 */
export const INGEST_PINNED_TABLES: ReadonlyArray<string> = [
	"alert_checks",
	"audit_log",
	"audit_trail_events",
	"cost_daily",
	"profiles",
	"search_console_daily",
]

const INGEST_PINNED_TABLE_PATTERNS: ReadonlyArray<{
	readonly table: string
	readonly pattern: RegExp
}> = Arr.map(INGEST_PINNED_TABLES, (table) => ({
	table,
	pattern: new RegExp(`\\b${table}\\b`),
}))

export const findIngestPinnedTable = (sql: string): string | undefined => {
	const masked = maskLiteralsAndComments(sql)
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(INGEST_PINNED_TABLE_PATTERNS, ({ pattern }) => pattern.test(masked)),
			({ table }) => table,
		),
	)
}
