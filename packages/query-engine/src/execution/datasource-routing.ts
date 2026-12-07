import { Array as Arr, Option } from "effect"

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
		const next = i + 1 < n ? (sql[i + 1] ?? "") : ""
		// Single-line comment
		if (ch === "-" && next === "-") {
			out.push("  ")
			i += 2
			while (i < n && sql[i] !== "\n") {
				out.push(" ")
				i += 1
			}
			continue
		}
		// Block comment
		if (ch === "/" && next === "*") {
			out.push("  ")
			i += 2
			while (i < n) {
				if (sql[i] === "*" && i + 1 < n && sql[i + 1] === "/") {
					out.push("  ")
					i += 2
					break
				}
				out.push(sql[i] === "\n" ? "\n" : " ")
				i += 1
			}
			continue
		}
		// Single-quoted string literal (handles '' and \')
		if (ch === "'") {
			out.push(" ")
			i += 1
			while (i < n) {
				if (sql[i] === "\\" && i + 1 < n) {
					out.push("  ")
					i += 2
					continue
				}
				if (sql[i] === "'") {
					out.push(" ")
					i += 1
					if (i < n && sql[i] === "'") {
						out.push(" ")
						i += 1
						continue
					}
					break
				}
				out.push(sql[i] === "\n" ? "\n" : " ")
				i += 1
			}
			continue
		}
		// Identifier quotes: consume as one unit so quotes/comment markers inside names
		// do not mask subsequent SQL, while turning delimiters into word boundaries.
		if (ch === "`" || ch === '"') {
			out.push(" ")
			i += 1
			while (i < n) {
				const c = sql[i] ?? ""
				if (c === "\\" && i + 1 < n) {
					out.push("  ")
					i += 2
					continue
				}
				if (c === ch) {
					if (i + 1 < n && sql[i + 1] === ch) {
						out.push("  ")
						i += 2
						continue
					}
					out.push(" ")
					i += 1
					break
				}
				out.push(c)
				i += 1
			}
			continue
		}
		out.push(ch)
		i += 1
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
