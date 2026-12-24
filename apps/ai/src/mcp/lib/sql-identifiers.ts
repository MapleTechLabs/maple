import type { RunSqlRewrite } from "@maple/mcp-outputs"
import {
	describeWarehouseTable,
	listWarehouseTables,
	type TableInfo,
} from "@maple/backend-core/warehouse/warehouse-catalog"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { matchAllIndexed, replaceWith } from "@maple/strings"

/** The column an unknown-identifier error names, as written. */
export const unknownIdentifierName = (message: string): string | undefined => {
	const match = Str.match(
		/identifier [`']([^`']+)[`']|Missing columns: '([^']+)'|no column [`']([^`']+)[`']/i,
	)(message)
	return Option.match(match, { onNone: () => undefined, onSome: (m) => m[1] ?? m[2] ?? m[3] })
}

// String literals (with '' and \' escapes), `--`/`#`/`/* */` comments, and quoted identifiers.
const SQL_TOKEN =
	/'(?:[^'\\]|\\[\s\S]|'')*'?|--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`(?:[^`]|``)*`?|"(?:[^"]|"")*"?/g

/**
 * The SQL with literals and comments blanked and quoted identifiers unquoted, keeping every
 * position, so `FROM \`traces\`` reads as a table while `'traces'` does not.
 */
export const identifierText = (sql: string): string =>
	replaceWith(sql, SQL_TOKEN, (token) => {
		if (token[0] !== "`" && token[0] !== '"') return Str.replace(/[^\n]/g, " ")(token)
		const closed = token.length > 1 && Str.endsWith(token[0])(token)
		return ` ${Str.slice(1, closed ? -1 : undefined)(token)}${closed ? " " : ""}`
	})

/** Names of the catalog tables the SQL reads (after FROM, JOIN or a comma), in first-mention order. */
export const referencedTableNames = (sql: string): ReadonlyArray<string> => {
	const text = identifierText(sql)
	return Arr.map(
		Arr.flatMap(listWarehouseTables(), (t) =>
			Option.match(
				Str.search(
					new RegExp(`(?:\\bFROM\\s+|\\bJOIN\\s+|,\\s*)(?:[A-Za-z_]\\w*\\.)?${t.name}\\b`, "i"),
				)(text),
				{ onNone: () => [], onSome: (at) => [{ name: t.name, at }] },
			),
		).sort((a, b) => Num.subtract(a.at, b.at)),
		(t) => t.name,
	)
}

/** The catalog tables the SQL reads, with their columns, in first-mention order. */
export const referencedTables = (sql: string): ReadonlyArray<TableInfo> =>
	Arr.flatMap(referencedTableNames(sql), (name) => {
		const info = describeWarehouseTable(name)
		return info === null ? [] : [info]
	})

/** `service.name`, `trace_id` and `TRACEID` all fold to `traceid`-style keys. */
const fold = (name: string) => Str.toLowerCase(Str.replace(/[._]/g, "")(name))

interface AliasTarget {
	readonly column: string
	readonly expr: string
}

const plain = (column: string): AliasTarget => ({ column, expr: column })

/** The expression every `DeploymentEnv` column is computed from; `of` is a qualifier with its dot. */
const deploymentEnvOf = (of: string) =>
	`coalesce(nullIf(${of}ResourceAttributes['deployment.environment.name'], ''), ${of}ResourceAttributes['deployment.environment'])`

/** The raw tables whose `DeploymentEnv` a self-managed cluster may not have yet. */
const LATE_ENVIRONMENT: ReadonlySet<string> = new Set(["traces", "logs"])

const DEPLOYMENT_ENV: AliasTarget = { column: "ResourceAttributes", expr: deploymentEnvOf("") }

/**
 * Names agents write for a column or map key, by folded name, with what each means in order of
 * preference. The first target whose column is on exactly one table the query reads is used.
 */
const KNOWN_ALIASES: ReadonlyMap<string, ReadonlyArray<AliasTarget>> = new Map([
	["service", [plain("ServiceName")]],
	["logbody", [plain("Body")]],
	["spanstatusmessage", [plain("StatusMessage")]],
	["statusdescription", [plain("StatusMessage")]],
	["stacktrace", [plain("ExceptionStacktrace")]],
	["count", [plain("SpanCount"), plain("UsageCount")]],
	["calls", [plain("SpanCount")]],
	["requestcount", [plain("SpanCount")]],
	["requests", [plain("SpanCount")]],
	["httproute", [{ column: "SpanAttributes", expr: "SpanAttributes['http.route']" }]],
	["httpmethod", [{ column: "SpanAttributes", expr: "SpanAttributes['http.request.method']" }]],
	["httpstatuscode", [{ column: "SpanAttributes", expr: "SpanAttributes['http.response.status_code']" }]],
	["deploymentenv", [DEPLOYMENT_ENV]],
	["deploymentenvironment", [plain("DeploymentEnv"), DEPLOYMENT_ENV]],
	["environment", [plain("DeploymentEnv"), DEPLOYMENT_ENV]],
	["commitsha", [{ column: "ResourceAttributes", expr: "ResourceAttributes['vcs.ref.head.revision']" }]],
	["serviceversion", [{ column: "ResourceAttributes", expr: "ResourceAttributes['service.version']" }]],
	["servicenamespace", [{ column: "ResourceAttributes", expr: "ResourceAttributes['service.namespace']" }]],
	[
		"serviceinstanceid",
		[{ column: "ResourceAttributes", expr: "ResourceAttributes['service.instance.id']" }],
	],
	["errortype", [{ column: "SpanAttributes", expr: "SpanAttributes['error.type']" }]],
])

/** A time column name read on a table whose time column is another one (`Minute` on an hourly rollup). */
const TIME_NAMES = new Set(["timestamp", "hour", "minute", "timeunix"])

/**
 * The real expression an unknown identifier was meant to be, only when exactly one fits
 * the tables the query reads: a spelling of a real column (`service.name` → `ServiceName`,
 * `Events.Name` → `EventsName`, `trace_id` → `TraceId`) or a known alias (`ServiceVersion`).
 * In a join the column must belong to one table, or the fix would be ambiguous.
 */
const identifierFix = (
	written: string,
	tables: ReadonlyArray<TableInfo>,
	qualifiers: ReadonlyMap<string, string>,
): string | undefined => {
	const owners = (column: string) =>
		Arr.filter(tables, (t) => Arr.some(t.columns, (c) => c.name === column)).length
	if (owners(written) > 0) return undefined
	const byFold = (name: string, unqualified: boolean) => {
		const columns = new Set(Arr.flatMap(tables, (t) => Arr.map(t.columns, (c) => c.name)))
		const [only, ...others] = Arr.filter([...columns], (c) => fold(c) === fold(name))
		return only !== undefined && others.length === 0 && (!unqualified || owners(only) === 1)
			? only
			: undefined
	}
	const whole = byFold(written, true)
	if (whole !== undefined) return whole
	const alias = Arr.findFirst(
		KNOWN_ALIASES.get(fold(written)) ?? [],
		(target) => owners(target.column) === 1,
	)
	if (Option.isSome(alias)) return alias.value.expr
	// Rollups keep time in `Hour`/`Minute`, metrics in `TimeUnix`: one table read, one time column.
	if (tables.length === 1 && TIME_NAMES.has(fold(written))) return tables[0]?.timeColumn
	// `t.trace_id`: keep the qualifier and fix the column from the table it names.
	const lastDot = Option.filter(Str.lastIndexOf(".")(written), (at) => at > 0)
	if (Option.isNone(lastDot)) return undefined
	const dot = lastDot.value
	const qualified = Arr.findFirst(tables, (t) => t.name === qualifiers.get(Str.slice(0, dot)(written)))
	if (Option.isNone(qualified)) return undefined
	const column = fold(Str.slice(Num.increment(dot))(written))
	if (LATE_ENVIRONMENT.has(qualified.value.name) && column === "deploymentenv")
		return deploymentEnvOf(Str.slice(0, Num.increment(dot))(written))
	const [only, ...others] = Arr.filter(qualified.value.columns, (c) => fold(c.name) === column)
	return only !== undefined && others.length === 0
		? `${Str.slice(0, Num.increment(dot))(written)}${only.name}`
		: undefined
}

const escapeRegExp = (text: string) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(text)

/**
 * Every use of `written` as an identifier, bare or quoted, replaced by `replacement`.
 * Literals and comments are left alone, as are longer names it is part of and function calls.
 */
const replaceIdentifier = (sql: string, written: string, replacement: string): string => {
	const pattern = new RegExp(`(?<![\\w.])${escapeRegExp(written)}(?![\\w.(])`, "g")
	const spans = Arr.map(matchAllIndexed(identifierText(sql), pattern), (m) => {
		const quote = sql[Num.decrement(m.index)]
		const quoted = (quote === "`" || quote === '"') && sql[Num.sum(m.index, written.length)] === quote
		return quoted
			? { start: Num.decrement(m.index), end: Num.increment(Num.sum(m.index, written.length)) }
			: { start: m.index, end: Num.sum(m.index, written.length) }
	})
	return Arr.reduceRight(
		spans,
		sql,
		(text, { start, end }) => `${Str.slice(0, start)(text)}${replacement}${Str.slice(end)(text)}`,
	)
}

/** SQL words that are never an alias, wherever an alias could stand. */
const KEYWORDS = new Set(
	Str.split(" ")(
		"and or not in is like ilike between as on using where prewhere having qualify group order limit " +
			"offset by asc desc nulls first last union except intersect settings format window over final " +
			"sample array join left right inner outer full cross semi anti any all asof global then else end " +
			"when from with into values interval",
	),
)

/** A relation after FROM, JOIN or a comma, and its alias unless that word is a keyword. */
const RELATION = new RegExp(
	`(?:\\bFROM\\s+|\\bJOIN\\s+|,\\s*)([A-Za-z_][\\w.]*)(?:\\s+(?:AS\\s+)?(?!(?:${Arr.join([...KEYWORDS], "|")})\\b)([A-Za-z_][\\w.]*))?`,
	"gi",
)

const relations = (sql: string) =>
	Arr.flatMap(Arr.fromIterable(Str.matchAll(RELATION)(identifierText(sql))), (m) =>
		m[1] === undefined ? [] : [{ name: m[1], alias: m[2] }],
	)

/**
 * Names the SQL defines itself, which are never column typos: `AS x`, `x AS (`, a relation's
 * alias (`FROM s service`, CTE or table), and an alias after `)` (`FROM (...) t`, `count() c`).
 */
export const definedNames = (sql: string): ReadonlySet<string> => {
	const text = identifierText(sql)
	return new Set([
		...Arr.flatMap(
			Arr.fromIterable(Str.matchAll(/\bAS\s+([A-Za-z_][\w.]*)|\b([A-Za-z_]\w*)\s+AS\s*\(/gi)(text)),
			(m) => {
				const name = m[1] ?? m[2]
				return name === undefined ? [] : [name]
			},
		),
		...Arr.filter(
			Arr.flatMap(Arr.fromIterable(Str.matchAll(/\)\s*([A-Za-z_][\w.]*)/g)(text)), (m) =>
				m[1] === undefined ? [] : [m[1]],
			),
			(name) => !KEYWORDS.has(Str.toLowerCase(name)),
		),
		...Arr.flatMap(relations(sql), (r) => (r.alias === undefined ? [] : [r.alias])),
	])
}

/** The catalog table each qualifier names: `FROM traces t`, `JOIN logs AS l`, `FROM a, b`. */
const tableQualifiers = (sql: string): ReadonlyMap<string, string> => {
	const catalog = new Set(Arr.map(listWarehouseTables(), (t) => t.name))
	return new Map(
		Arr.flatMap(relations(sql), ({ name, alias }) => {
			const table = Str.split(".")(name).at(-1) ?? name
			if (!catalog.has(table)) return []
			return Arr.map([name, table, ...(alias === undefined ? [] : [alias])], (q) => [q, table] as const)
		}),
	)
}

/**
 * The qualifier of `written` names more than one relation (a CTE in one scope, a table in
 * another), so a rewrite of every `q.col` would also change the scope where it was valid.
 */
const qualifierReused = (sql: string, written: string): boolean => {
	const dot = Option.filter(Str.lastIndexOf(".")(written), (at) => at > 0)
	if (Option.isNone(dot)) return false
	const qualifier = Str.toLowerCase(Str.slice(0, dot.value)(written))
	const binds = Arr.filter(
		relations(sql),
		({ name, alias }) =>
			(alias !== undefined && Str.toLowerCase(alias) === qualifier) ||
			Str.toLowerCase(Str.split(".")(name).at(-1) ?? name) === qualifier,
	)
	return binds.length > 1
}

export type IdentifierRewrite = typeof RunSqlRewrite.Type

/**
 * `traces` and `logs` as every cluster has them: one below migration 0088 or 0089 lacks
 * `DeploymentEnv`, so a repair reads the attributes the column is computed from, right on both.
 */
const withoutLateColumns = (table: TableInfo): TableInfo =>
	LATE_ENVIRONMENT.has(table.name)
		? { ...table, columns: Arr.filter(table.columns, (c) => c.name !== "DeploymentEnv") }
		: table

const hasDeploymentEnv = (tables: ReadonlyArray<TableInfo>, name: string) =>
	Arr.some(tables, (t) => t.name === name && Arr.some(t.columns, (c) => c.name === "DeploymentEnv"))

/** The SQL with the identifier an error named replaced, or undefined when no single fix fits. */
export const fixUnknownIdentifier = (
	sql: string,
	message: string,
): { readonly sql: string; readonly rewrite: IdentifierRewrite } | undefined => {
	const written = unknownIdentifierName(message)
	if (written !== undefined && qualifierReused(sql, written)) return undefined
	const qualifiers = tableQualifiers(sql)
	// A table alias is a name the query defines, `AS` or not; renaming it breaks the FROM.
	if (written === undefined || definedNames(sql).has(written) || qualifiers.has(written)) return undefined
	const tables = Arr.map(referencedTables(sql), withoutLateColumns)
	const fix = identifierFix(written, tables, qualifiers)
	if (fix === undefined) return undefined
	// Joined to a raw table, whose own `DeploymentEnv` a migrated cluster would find ambiguous.
	const owner =
		fix === "DeploymentEnv" && Arr.some(tables, (t) => LATE_ENVIRONMENT.has(t.name))
			? Arr.findLast(
					[...qualifiers],
					([, table]) => !LATE_ENVIRONMENT.has(table) && hasDeploymentEnv(tables, table),
				)
			: Option.none()
	const to = Option.match(owner, { onNone: () => fix, onSome: ([qualifier]) => `${qualifier}.${fix}` })
	const fixed = replaceIdentifier(sql, written, to)
	return fixed === sql ? undefined : { sql: fixed, rewrite: { from: written, to } }
}
