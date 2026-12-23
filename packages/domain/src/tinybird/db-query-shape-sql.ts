/**
 * Shared SQL fragments for deriving a database query *shape* — a low-cardinality
 * label plus a normalized grouping key — from a span's OpenTelemetry attributes.
 *
 * These fragments are used in TWO places that MUST produce byte-identical SQL,
 * or the same query would be assigned different keys in the sealed hourly
 * rollup (`service_map_db_query_shapes_hourly_mv`) vs. the in-progress-hour raw
 * fallback in `@maple/query-engine`, and the two branches would fail to merge:
 *
 *   - write side: `service_map_db_query_shapes_hourly_mv` (this package)
 *   - read side:  `serviceDb*SQL` builders (packages/query-engine, raw branch)
 *
 * This file deliberately imports nothing but `effect` (plain strings only) so pulling
 * it into the query-engine / web / cli bundles does not drag in the Tinybird SDK.
 *
 * OTEL database semantic-convention note: the query shape lives in *attributes*,
 * and a conformant DB-client span name already IS `db.query.summary`
 * (e.g. "SELECT users"). A generic span name like "execute" means the
 * instrumentation isn't following the spec — so `SpanName` is only ever a last
 * resort here, never the preferred shape.
 *
 * The fragments reference the raw `traces` columns `SpanAttributes`, `SpanName`
 * directly, so they're only valid in a scope where those columns are present.
 */

import { Array as Arr, Option, Record as Rec, String as Str } from "effect"

/**
 * `db.system.name` (stable semconv) with `db.system` (legacy) fallback, as the span spells it.
 * For presence checks; a node's identity is the canonical `DB_SYSTEM_ATTR_SQL`.
 */
export const DB_SYSTEM_RAW_ATTR_SQL =
	"coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system'])"

/**
 * Spellings of one database system, keyed by the alias, valued by the current `db.system.name`
 * value. The stable database semconv renamed these, and an SDK moves from one to the other release
 * by release, so without the alias one database is two service-map nodes for as long as a fleet
 * runs both. `postgres` and `sqlserver` are not registry values; drivers send them anyway.
 */
export const DB_SYSTEM_ALIASES = {
	postgres: "postgresql",
	mssql: "microsoft.sql_server",
	sqlserver: "microsoft.sql_server",
	oracle: "oracle.db",
	db2: "ibm.db2",
	informix: "ibm.informix",
	netezza: "ibm.netezza",
	hanadb: "sap.hana",
	maxdb: "sap.maxdb",
	dynamodb: "aws.dynamodb",
	redshift: "aws.redshift",
	cosmosdb: "azure.cosmosdb",
	spanner: "gcp.spanner",
	intersystems_cache: "intersystems.cache",
	adabas: "softwareag.adabas",
	ingres: "actian.ingres",
	firebird: "firebirdsql",
	h2: "h2database",
} as const

const DB_SYSTEM_ALIAS_ENTRIES = Rec.toEntries(DB_SYSTEM_ALIASES)

const sqlStringList = (values: ReadonlyArray<string>) =>
	`[${Arr.join(
		Arr.map(values, (value) => `'${value}'`),
		", ",
	)}]`

/**
 * One value per database system: lowercased, then an alias mapped to its current name. Applied
 * where the rollups are written and again where they are read, so rows stored under an alias
 * before the views aliased them land on the same node.
 */
export const canonicalDbSystemSql = (system: string): string =>
	`transform(lower(${system}), ${sqlStringList(Arr.map(DB_SYSTEM_ALIAS_ENTRIES, ([alias]) => alias))}, ${sqlStringList(Arr.map(DB_SYSTEM_ALIAS_ENTRIES, ([, current]) => current))})`

/** `canonicalDbSystemSql` for a value held in TypeScript, such as a filter a caller passes. */
export const canonicalDbSystem = (system: string): string => {
	const lowered = Str.toLowerCase(system)
	return Option.match(
		Arr.findFirst(DB_SYSTEM_ALIAS_ENTRIES, ([alias]) => alias === lowered),
		{ onNone: () => lowered, onSome: ([, current]) => current },
	)
}

/** The canonical database system of a span: the identity every database rollup is keyed on. */
export const DB_SYSTEM_ATTR_SQL = canonicalDbSystemSql(DB_SYSTEM_RAW_ATTR_SQL)

/**
 * Sentinel `db.namespace` value for a database reached through Cloudflare
 * Hyperdrive. Hyperdrive presents Postgres to the driver with its 32-char hex
 * config ID as the database name, and there is a *separate config per deployment
 * environment*, so the raw namespace explodes into one service-map node per
 * Worker/PR-preview binding — all fronting the same database. We collapse those
 * opaque IDs (see `OPAQUE_DB_NAMESPACE_RE`) to this single readable value; the UI
 * brands the node as "Hyperdrive". Kept in sync with the read-side collapse in
 * `@maple/query-engine` (`collapseHyperdriveNs`) and the frontend resolver.
 */
export const HYPERDRIVE_DB_NAMESPACE = "hyperdrive"

/**
 * Matches an *opaque* database namespace that should collapse to
 * `HYPERDRIVE_DB_NAMESPACE`: a bare 32-char hex string (a Cloudflare Hyperdrive
 * config ID) or a `*.hyperdrive.local` host (the `server.address`/`net.peer.name`
 * fallback). `[.]` matches a literal dot without a backslash, so the pattern
 * carries no escapes — it embeds byte-identically in both the raw SQL below and
 * the escaped DSL `match()` literal on the read side.
 */
export const OPAQUE_DB_NAMESPACE_RE = "^([0-9a-fA-F]{32}|.*[.]hyperdrive[.]local)$"

/** Raw identity coalesce: `db.namespace` → `db.name` → `server.address` → `net.peer.name`. */
const DB_NAMESPACE_COALESCE_SQL =
	"coalesce(nullIf(SpanAttributes['db.namespace'], ''), nullIf(SpanAttributes['db.name'], ''), nullIf(SpanAttributes['server.address'], ''), SpanAttributes['net.peer.name'])"

/**
 * Best-available database identity disambiguator, by the semconv target-identity
 * order (`db.namespace` → `server.address`), each with its legacy spelling as
 * fallback (`db.name`, `net.peer.name`), then collapsed to `HYPERDRIVE_DB_NAMESPACE`
 * when it is an opaque Hyperdrive identifier. Empty when the instrumentation emits
 * none of them — those spans keep collapsing into the per-system generic node.
 *
 * MUST stay byte-identical to the compiled `collapseHyperdriveNs(dbNamespaceCoalesce)`
 * DSL on the read side (`packages/query-engine` service-map.ts) — see the header.
 */
export const DB_NAMESPACE_ATTR_SQL = `if(match(${DB_NAMESPACE_COALESCE_SQL}, '${OPAQUE_DB_NAMESPACE_RE}'), '${HYPERDRIVE_DB_NAMESPACE}', ${DB_NAMESPACE_COALESCE_SQL})`

/** Full query text: `db.query.text` (stable semconv) with `db.statement` (legacy) fallback. */
export const DB_STATEMENT_SQL =
	"coalesce(nullIf(SpanAttributes['db.query.text'], ''), SpanAttributes['db.statement'])"

/**
 * Wrap a statement-text expression in a normalization pipeline that produces a
 * stable shape signature: lowercase, strip string + numeric literals to `?`,
 * collapse `IN (...)` lists to `in (?)`, collapse whitespace, trim. Two
 * statements that differ only in literal values normalize identically.
 *
 * Patterns use `String.raw` so the source backslash count matches the
 * ClickHouse string-literal level 1:1 (CH then halves `\\` → `\` for RE2).
 * Verified against ClickHouse RE2.
 */
const normalizeStatementSql = (stmt: string): string =>
	String.raw`replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(lower(${stmt}), '\'[^\']*\'', '?'), '\\bin\\s*\\([^)]*\\)', 'in (?)'), '[0-9]+(\\.[0-9]+)?', '?'), '\\s+', ' '), '^\\s+|\\s+$', '')`

/**
 * A human-presentable form of a statement for use as the query-shape LABEL:
 * strip string + numeric literals to `?`, collapse `IN (...)` lists and
 * whitespace, but PRESERVE case (unlike `normalizeStatementSql`, which
 * lowercases for the grouping key). This is the shape made visible — it
 * distinguishes co-located shapes (e.g. several different SELECTs on the same
 * table) that a terse `{op} {table}` summary flattens into one indistinct row.
 * Driver-generic op names (e.g. db.operation.name="execute") make that summary
 * useless, so the read path prefers this whenever statement text exists.
 */
export const presentableStatementSql = (stmt: string): string =>
	String.raw`trimBoth(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(${stmt}, '\'[^\']*\'', '?'), '(?i)\\bin\\s*\\([^)]*\\)', 'IN (?)'), '[0-9]+(\\.[0-9]+)?', '?'), '\\s+', ' '))`

/**
 * Best-effort low-cardinality summary derived from raw statement text when the
 * instrumentation didn't emit `db.query.summary`: `{VERB} {first table}`
 * (e.g. "SELECT users", "UPDATE public.accounts"). Empty when no statement.
 *
 * `upper`, not `upperUTF8`: the input is an RE2 `\w+` capture (ASCII-only), so
 * the two are byte-identical here — and `upperUTF8` is ICU-gated since
 * ClickHouse 24.8, absent from the non-ICU libchdb that local mode embeds
 * (using it broke fresh `maple start` store bootstrap).
 */
const derivedStatementSummarySql = (stmt: string): string =>
	String.raw`if(${stmt} != '', trimBoth(concat(upper(extract(${stmt}, '^\\s*(\\w+)')), if(extract(${stmt}, '(?i)(?:from|into|update|join|table)\\s+\\W?([\\w.]+)') != '', concat(' ', extract(${stmt}, '(?i)(?:from|into|update|join|table)\\s+\\W?([\\w.]+)')), ''))), '')`

/**
 * `{db.operation.name} {db.collection.name|db.namespace}` (e.g. "SELECT users",
 * "HSET cache") when `db.operation.name` is present, else empty. This is the
 * OTEL-recommended composition of `db.query.summary` from its parts.
 */
const DERIVED_OPERATION_SUMMARY_SQL = `if(SpanAttributes['db.operation.name'] != '', trimBoth(concat(SpanAttributes['db.operation.name'], if(coalesce(nullIf(SpanAttributes['db.collection.name'], ''), SpanAttributes['db.namespace']) != '', concat(' ', coalesce(nullIf(SpanAttributes['db.collection.name'], ''), SpanAttributes['db.namespace'])), ''))), '')`

/**
 * The human-readable query shape label, by OTEL-attribute precedence:
 *   1. db.query.summary           — canonical low-cardinality shape
 *   2. {operation.name} {target}  — composed from operation + collection/namespace
 *   3. {VERB} {table}             — derived from raw statement text
 *   4. query.context              — Maple's own friendly warehouse-query label
 *   5. db.operation.name / db.operation
 *   6. SpanName                   — silent last resort (non-conformant naming)
 */
const queryLabelSql = (statement: string): string => `coalesce(
  nullIf(SpanAttributes['db.query.summary'], ''),
  nullIf(${DERIVED_OPERATION_SUMMARY_SQL}, ''),
  nullIf(${derivedStatementSummarySql(statement)}, ''),
  nullIf(SpanAttributes['query.context'], ''),
  nullIf(SpanAttributes['db.operation.name'], ''),
  nullIf(SpanAttributes['db.operation'], ''),
  SpanName
)`
export const DB_QUERY_LABEL_SQL = queryLabelSql(DB_STATEMENT_SQL)

/**
 * The label for text that leaves Maple: string literals and comments go before the table is looked
 * for, since `'from ada'` would name a table `ada`. A quoted plain identifier stays. Where
 * databases disagree on the end of a value or comment, nothing after that point is read.
 */
export const DB_QUERY_PUBLIC_LABEL_SQL = queryLabelSql(
	String.raw`replaceRegexpAll(${DB_STATEMENT_SQL}, '(?s)("[\\w.]*"|\\x60[\\w.]*\\x60)|\\b[nN]?[qQ]\'.*|\'[^\'\\\\]*(?:\'|\\\\.*|$)|"[^"\\\\]*(?:"|\\\\.*|$)|\\x60[^\\x60]*(?:\\x60|$)|\\$\\w*\\$.*|--(?:[ \\t\\r][^\\n]*|\\n|.*)|#.*|/\\*.*?(?:\\*/|/\\*.*|$)', ' \\1 ')`,
)

/**
 * The grouping key (a string), by precedence:
 *   1. db.query.fingerprint (legacy: db.statement.fingerprint) — when instrumentation provides it
 *   2. cityHash64(normalize(statement text))    — literal-normalized shape hash
 *   3. cityHash64(label)                         — already-low-cardinality fallback
 *
 * (2) is what stops `WHERE id = 1` / `WHERE id = 2` from fragmenting into
 * separate shapes when only inlined-literal statement text is available.
 */
export const DB_QUERY_KEY_SQL = `coalesce(
  nullIf(SpanAttributes['db.query.fingerprint'], ''),
  nullIf(SpanAttributes['db.statement.fingerprint'], ''),
  nullIf(if(${DB_STATEMENT_SQL} != '', toString(cityHash64(${normalizeStatementSql(DB_STATEMENT_SQL)})), ''), ''),
  toString(cityHash64(${DB_QUERY_LABEL_SQL}))
)`

/**
 * `DB_QUERY_KEY_SQL` as a `multiIf`, which evaluates a branch only when the ones before it fall
 * through: the same key, without normalizing the statement of a span that carries a fingerprint
 * (`coalesce` evaluates every argument). For filtering raw spans by key; the rollups keep
 * `DB_QUERY_KEY_SQL`, whose text their migrations embed.
 */
export const DB_QUERY_KEY_LAZY_SQL = `multiIf(
  SpanAttributes['db.query.fingerprint'] != '', SpanAttributes['db.query.fingerprint'],
  SpanAttributes['db.statement.fingerprint'] != '', SpanAttributes['db.statement.fingerprint'],
  ${DB_STATEMENT_SQL} != '', toString(cityHash64(${normalizeStatementSql(DB_STATEMENT_SQL)})),
  toString(cityHash64(${DB_QUERY_LABEL_SQL}))
)`
