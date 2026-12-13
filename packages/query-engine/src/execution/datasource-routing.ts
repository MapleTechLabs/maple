import { Number as Num, Array as Arr, Option } from "effect"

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

/**
 * Blank out SQL comments (`-- ...`, `/* ... *\/`) and single-quoted string
 * literals (`'...'`), while replacing identifier quote delimiters (`` ` ``, `"`)
 * with spaces so both bare and quoted table references (`\`alert_checks\``,
 * `"alert_checks"`) remain visible to word-boundary checks.
 */
const maskStringsAndCommentsKeepIdentifiers = (sql: string): string => {
	const out: string[] = []
	let i = 0
	const n = sql.length
	while (i < n) {
		const ch = sql[i] ?? ""
		const next = Num.increment(i) < n ? (sql[Num.increment(i)] ?? "") : ""
		// Single-line comment
		if (ch === "-" && next === "-") {
			out.push("  ")
			i = Num.sum(i, 2)
			while (i < n && sql[i] !== "\n") {
				out.push(" ")
				i = Num.increment(i)
			}
			continue
		}
		// Block comment
		if (ch === "/" && next === "*") {
			out.push("  ")
			i = Num.sum(i, 2)
			while (i < n) {
				if (sql[i] === "*" && Num.increment(i) < n && sql[Num.increment(i)] === "/") {
					out.push("  ")
					i = Num.sum(i, 2)
					break
				}
				out.push(sql[i] === "\n" ? "\n" : " ")
				i = Num.increment(i)
			}
			continue
		}
		// Single-quoted string literal (handles '' and \')
		if (ch === "'") {
			out.push(" ")
			i = Num.increment(i)
			while (i < n) {
				if (sql[i] === "\\" && Num.increment(i) < n) {
					out.push("  ")
					i = Num.sum(i, 2)
					continue
				}
				if (sql[i] === "'") {
					out.push(" ")
					i = Num.increment(i)
					if (i < n && sql[i] === "'") {
						out.push(" ")
						i = Num.increment(i)
						continue
					}
					break
				}
				out.push(sql[i] === "\n" ? "\n" : " ")
				i = Num.increment(i)
			}
			continue
		}
		// Identifier quotes: consume as one unit so quotes/comment markers inside names
		// do not mask subsequent SQL, while turning delimiters into word boundaries.
		if (ch === "`" || ch === '"') {
			out.push(" ")
			i = Num.increment(i)
			while (i < n) {
				const c = sql[i] ?? ""
				if (c === "\\" && Num.increment(i) < n) {
					out.push("  ")
					i = Num.sum(i, 2)
					continue
				}
				if (c === ch) {
					if (Num.increment(i) < n && sql[Num.increment(i)] === ch) {
						out.push("  ")
						i = Num.sum(i, 2)
						continue
					}
					out.push(" ")
					i = Num.increment(i)
					break
				}
				out.push(c)
				i = Num.increment(i)
			}
			continue
		}
		out.push(ch)
		i = Num.increment(i)
	}
	return Arr.join(out, "")
}

export const findIngestPinnedTable = (sql: string): string | undefined => {
	const searchable = maskStringsAndCommentsKeepIdentifiers(sql)
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(INGEST_PINNED_TABLE_PATTERNS, ({ pattern }) => pattern.test(searchable)),
			({ table }) => table,
		),
	)
}
