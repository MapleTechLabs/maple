/**
 * Native ClickHouse DDL emitter.
 *
 * Consumes the Tinybird `.datasource` / `.pipe` text resources produced by the
 * existing `buildTinybirdProjectManifest()` and translates them into vanilla
 * ClickHouse `CREATE TABLE` / `CREATE MATERIALIZED VIEW` statements suitable
 * for a self-managed ClickHouse server.
 *
 * The Tinybird text format is already mostly ClickHouse-native — column types,
 * engine names, sorting/partition keys all use ClickHouse syntax. The pieces
 * we strip / rewrite are:
 *
 *   - `\`json:$.path\`` annotations on columns (Tinybird ingestion hint)
 *   - `FORWARD_QUERY` blocks (Tinybird-only schema-evolution backfill)
 *   - `INDEXES >` blocks (Tinybird-only top-level section; folded into CREATE TABLE)
 *   - `TYPE MATERIALIZED` + `DATASOURCE` (folded into CREATE MATERIALIZED VIEW … TO …)
 *
 * and we append the ClickHouse-only columns from `clickhouse-only-columns.ts`.
 */

import { TINYBIRD_ONLY_DATASOURCES } from "../tinybird/tinybird-only"
import { clickHouseOnlyColumns } from "./clickhouse-only-columns"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

export type EngineFlavor = "MergeTree" | "ReplicatedMergeTree" | "SharedMergeTree"

export interface EmitterOptions {
	readonly database?: string
	readonly engineFlavor?: EngineFlavor
	readonly ifNotExists?: boolean
}

const defaultOptions: Required<EmitterOptions> = {
	database: "",
	engineFlavor: "MergeTree",
	ifNotExists: true,
}

const resolve = (options?: EmitterOptions): Required<EmitterOptions> => ({
	...defaultOptions,
	...options,
})

const qualified = (name: string, database: string): string =>
	database.length > 0 ? `${quoteIdent(database)}.${quoteIdent(name)}` : quoteIdent(name)

const quoteIdent = (name: string): string =>
	/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${Str.replace(/`/g, "``")(name)}\``

const stripJsonPathAnnotations = (line: string): string => Str.replace(/\s*`json:[^`]*`/g, "")(line)

const indent = (lines: ReadonlyArray<string>, prefix = "    "): string =>
	Arr.join(
		Arr.map(lines, (line) => `${prefix}${line}`),
		"\n",
	)

interface ParsedDatasourceSchema {
	readonly description: string
	readonly columns: ReadonlyArray<string>
	readonly engine: string
	readonly partitionKey: string
	readonly sortingKey: string
	/** Empty when the primary key is the sorting key. */
	readonly primaryKey: string
	readonly ttl: string | undefined
	readonly indexes: ReadonlyArray<string>
}

interface ParsedPipe {
	readonly description: string
	readonly sql: string
	readonly target: string
}

const SECTION_HEADER = /^([A-Z_][A-Z0-9_]*)([\s\S]*)$/

const parseDatasource = (content: string): ParsedDatasourceSchema => {
	const lines = Str.split("\n")(content)

	let description = ""
	const schemaLines: string[] = []
	let engine = ""
	let partitionKey = ""
	let sortingKey = ""
	let primaryKey = ""
	let ttl: string | undefined
	const indexLines: string[] = []

	let currentBlock: "DESCRIPTION" | "SCHEMA" | "INDEXES" | "FORWARD_QUERY" | null = null
	const blockBuffer: string[] = []

	const flushBlock = () => {
		const body = Str.trim(
			Arr.join(
				Arr.map(blockBuffer, (l) => Str.replace(/^    /, "")(l)),
				"\n",
			),
		)
		switch (currentBlock) {
			case "DESCRIPTION":
				description = body
				break
			case "SCHEMA": {
				const cols = Arr.filter(
					Arr.map(Str.split(/,\s*\n/)(body), (c) => Str.trim(Str.replace(/\n\s+/g, " ")(c))),
					(c) => c.length > 0,
				)
				schemaLines.push(...cols)
				break
			}
			case "INDEXES":
				indexLines.push(
					...Arr.filter(
						Arr.map(Str.split("\n")(body), (l) => Str.trim(l)),
						(l) => l.length > 0,
					),
				)
				break
			case "FORWARD_QUERY":
				// Intentionally ignored for self-managed ClickHouse — see file header.
				break
			default:
				break
		}
		blockBuffer.length = 0
		currentBlock = null
	}

	for (let i = 0; i < lines.length; i = Num.increment(i)) {
		const line = lines[i] ?? ""
		const trimmed = Str.trim(line)
		if (trimmed.length === 0) {
			if (currentBlock !== null) {
				blockBuffer.push(line)
			}
			continue
		}

		const startsBlockOrField = !Str.startsWith(" ")(line) && !Str.startsWith("\t")(line)
		if (startsBlockOrField && currentBlock !== null) {
			flushBlock()
		}

		const match = SECTION_HEADER.exec(line)
		if (startsBlockOrField && match) {
			const key = match[1] ?? ""
			const valueRaw = Str.trim(match[2] ?? "")

			switch (key) {
				case "DESCRIPTION":
				case "SCHEMA":
				case "INDEXES":
				case "FORWARD_QUERY":
					currentBlock = key
					continue
				case "ENGINE":
					engine = stripQuotes(valueRaw)
					continue
				case "ENGINE_PARTITION_KEY":
					partitionKey = stripQuotes(valueRaw)
					continue
				case "ENGINE_SORTING_KEY":
					sortingKey = stripQuotes(valueRaw)
					continue
				case "ENGINE_PRIMARY_KEY":
					primaryKey = stripQuotes(valueRaw)
					continue
				case "ENGINE_TTL":
					ttl = stripQuotes(valueRaw)
					continue
				default:
					// Unknown top-level keys are intentionally swallowed; the
					// Tinybird format includes some that don't affect ClickHouse
					// (KAFKA_*, IMPORTING, SHARED_WITH). Log nothing — generator
					// CI catches drift via snapshot diff.
					continue
			}
		}

		if (currentBlock !== null) {
			blockBuffer.push(line)
		}
	}

	if (currentBlock !== null) {
		flushBlock()
	}

	if (engine.length === 0) {
		throw new Error("Datasource is missing an ENGINE declaration")
	}
	if (engine !== "Null" && sortingKey.length === 0) {
		throw new Error("Datasource is missing an ENGINE_SORTING_KEY declaration")
	}

	return {
		description,
		columns: Arr.map(schemaLines, stripJsonPathAnnotations),
		engine,
		partitionKey,
		sortingKey,
		primaryKey,
		ttl,
		indexes: indexLines,
	}
}

const stripQuotes = (raw: string): string => {
	const trimmed = Str.trim(raw)
	if (Str.startsWith('"')(trimmed) && Str.endsWith('"')(trimmed)) {
		return Str.slice(1, -1)(trimmed)
	}
	return trimmed
}

const parsePipe = (content: string): ParsedPipe => {
	const lines = Str.split("\n")(content)

	let description = ""
	let sql = ""
	let target = ""

	let currentBlock: "DESCRIPTION" | "SQL" | null = null
	const blockBuffer: string[] = []

	const flushBlock = () => {
		const body = Str.trim(
			Arr.join(
				Arr.map(blockBuffer, (l) => Str.replace(/^    /, "")(l)),
				"\n",
			),
		)
		switch (currentBlock) {
			case "DESCRIPTION":
				description = body
				break
			case "SQL":
				sql = body
				break
			default:
				break
		}
		blockBuffer.length = 0
		currentBlock = null
	}

	for (let i = 0; i < lines.length; i = Num.increment(i)) {
		const line = lines[i] ?? ""
		const trimmed = Str.trim(line)
		if (trimmed.length === 0) {
			if (currentBlock !== null) blockBuffer.push(line)
			continue
		}

		const startsBlockOrField = !Str.startsWith(" ")(line) && !Str.startsWith("\t")(line)
		if (startsBlockOrField && currentBlock !== null) {
			flushBlock()
		}

		const match = SECTION_HEADER.exec(line)
		if (startsBlockOrField && match) {
			const key = match[1] ?? ""
			const valueRaw = Str.trim(match[2] ?? "")

			switch (key) {
				case "DESCRIPTION":
				case "SQL":
					currentBlock = key
					continue
				case "NODE":
					// Tinybird requires a NODE name; ClickHouse MVs don't.
					continue
				case "TYPE":
					if (Str.toUpperCase(stripQuotes(valueRaw)) !== "MATERIALIZED") {
						throw new Error(`Unsupported pipe TYPE: ${valueRaw}`)
					}
					continue
				case "DATASOURCE":
					target = stripQuotes(valueRaw)
					continue
				default:
					continue
			}
		}

		if (currentBlock !== null) blockBuffer.push(line)
	}

	if (currentBlock !== null) flushBlock()

	if (sql.length === 0) {
		throw new Error("Pipe is missing a SQL block")
	}
	if (target.length === 0) {
		throw new Error("Pipe is missing a DATASOURCE target")
	}

	return { description, sql, target }
}

const formatEngine = (parsedEngine: string, flavor: EngineFlavor): string => {
	// Most Tinybird engines map 1:1 to ClickHouse engines.
	// `MergeTree` itself is the only one we substitute when targeting
	// ReplicatedMergeTree / SharedMergeTree clusters; the *MergeTree variants
	// (Aggregating/Summing/Replacing) are kept as-is.
	if (parsedEngine === "MergeTree" && flavor !== "MergeTree") {
		return flavor
	}
	return parsedEngine
}

const buildIndexClause = (raw: string): string => {
	// Input form (Tinybird):
	//   idx_trace_id TraceId TYPE bloom_filter(0.01) GRANULARITY 1
	// Output form (ClickHouse inside the column list):
	//   INDEX idx_trace_id TraceId TYPE bloom_filter(0.01) GRANULARITY 1
	return `INDEX ${raw}`
}

export interface ResourceContent {
	readonly name: string
	readonly content: string
}

const ROW_RETENTION_PARTITION = /^\(RetentionDays, (toDate\(\w+\))\)$/
const RETENTION_DAYS_DEFAULT = /^RetentionDays UInt16 DEFAULT (\d+)\b/

/**
 * A table partitioned by `RetentionDays` keeps one period here: self-managed inserts never stamp
 * it (`SELF_MANAGED_INSERT_OMITTED_COLUMNS`), so every row holds the column default.
 */
const withSelfManagedRetention = (parsed: ParsedDatasourceSchema): ParsedDatasourceSchema => {
	const day = Option.getOrUndefined(
		Option.flatMapNullishOr(Str.match(ROW_RETENTION_PARTITION)(parsed.partitionKey), (m) => m[1]),
	)
	const days = Option.getOrUndefined(
		Arr.findFirst(parsed.columns, (column) =>
			Option.flatMapNullishOr(Str.match(RETENTION_DAYS_DEFAULT)(Str.trim(column)), (m) => m[1]),
		),
	)
	return day === undefined || days === undefined
		? parsed
		: { ...parsed, partitionKey: day, ttl: `${day} + INTERVAL ${days} DAY` }
}

/**
 * Tables partitioned only in Tinybird, where one partition per table made a rebuild's cleanup too
 * large to commit. Self-managed ClickHouse keeps them unpartitioned, as its existing tables are.
 */
const TINYBIRD_ONLY_PARTITIONS: ReadonlySet<string> = new Set(["service_usage"])

export const emitCreateTable = (datasource: ResourceContent, options?: EmitterOptions): string => {
	const opts = resolve(options)
	const emitted = withSelfManagedRetention(parseDatasource(datasource.content))
	const parsed = TINYBIRD_ONLY_PARTITIONS.has(datasource.name) ? { ...emitted, partitionKey: "" } : emitted

	const ifNotExists = opts.ifNotExists ? "IF NOT EXISTS " : ""
	const tableRef = qualified(datasource.name, opts.database)

	const columns = [...parsed.columns, ...(clickHouseOnlyColumns.get(datasource.name) ?? [])]
	const innerLines = [
		...Arr.map(
			columns,
			(col, i) => `${col}${i < Num.decrement(columns.length) || parsed.indexes.length > 0 ? "," : ""}`,
		),
		...Arr.map(
			parsed.indexes,
			(idx, i) => `${buildIndexClause(idx)}${i < Num.decrement(parsed.indexes.length) ? "," : ""}`,
		),
	]

	const lines = [
		`CREATE TABLE ${ifNotExists}${tableRef} (`,
		indent(innerLines),
		`)`,
		`ENGINE = ${formatEngine(parsed.engine, opts.engineFlavor)}`,
	]

	if (parsed.partitionKey.length > 0) {
		lines.push(`PARTITION BY ${parsed.partitionKey}`)
	}
	if (parsed.primaryKey.length > 0) {
		lines.push(`PRIMARY KEY (${parsed.primaryKey})`)
	}
	if (parsed.sortingKey.length > 0) {
		lines.push(`ORDER BY (${parsed.sortingKey})`)
	}
	if (parsed.ttl !== undefined && parsed.ttl.length > 0) {
		lines.push(`TTL ${parsed.ttl}`)
	}

	return Arr.join(lines, "\n")
}

/**
 * A ClickHouse MV writes `TO <target>`, a pre-existing table; the Tinybird `.pipe`
 * format names that target with `DATASOURCE <name>`.
 */
export const emitCreateMaterializedView = (pipe: ResourceContent, options?: EmitterOptions): string => {
	const opts = resolve(options)
	const parsed = parsePipe(pipe.content)

	const ifNotExists = opts.ifNotExists ? "IF NOT EXISTS " : ""
	const viewRef = qualified(pipe.name, opts.database)
	const targetRef = qualified(parsed.target, opts.database)

	return Arr.join(
		[`CREATE MATERIALIZED VIEW ${ifNotExists}${viewRef} TO ${targetRef} AS`, parsed.sql],
		"\n",
	)
}

/**
 * Emit the JSONPath ingestion spec for a single datasource as plain JSON.
 *
 * Each entry maps a column name → its `$.path` (or `null` if the column has
 * no JSONPath, e.g. it's populated by a materialized view rather than direct
 * ingest). Useful for downstream consumers that want to reproduce Tinybird's
 * NDJSON ingestion mapping when bringing their own ingest path.
 */
export const emitJsonPathSpec = (
	datasource: ResourceContent,
): ReadonlyArray<{
	readonly column: string
	readonly type: string
	readonly jsonPath: string | null
	readonly hasDefaultExpression: boolean
}> => {
	const parsed = parseDatasource(datasource.content)
	const original = Str.split("\n")(datasource.content)

	const colJsonPath = new Map<string, string>()
	for (const line of original) {
		const m = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s[^`]*`json:([^`]+)`/.exec(line)
		if (m) {
			const colName = m[1]
			const path = m[2]
			if (colName && path) colJsonPath.set(colName, path)
		}
	}

	return Arr.map(parsed.columns, (col) => {
		const colMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+?)(?:\s+DEFAULT\s+.*)?$/.exec(col)
		const name = colMatch?.[1] ?? Str.split(/\s+/)(col)[0] ?? ""
		const type = colMatch?.[2] ?? ""
		return {
			column: name,
			type,
			jsonPath: colJsonPath.get(name) ?? null,
			hasDefaultExpression: /\s+DEFAULT\s+/i.test(col),
		}
	})
}

// `parseEmittedStatement` reads back only what the emitters produce (the SQL shipped in
// `latestSnapshotStatements`), not arbitrary ClickHouse DDL, to diff it against a
// customer's live `system.columns`.

export interface EmittedTableColumn {
	readonly name: string
	readonly type: string
}

export interface EmittedTable {
	readonly kind: "table"
	readonly name: string
	readonly columns: ReadonlyArray<EmittedTableColumn>
}

export interface EmittedMaterializedView {
	readonly kind: "materialized_view"
	readonly name: string
	readonly target: string
}

export type EmittedStatement = EmittedTable | EmittedMaterializedView

const COLUMN_CLAUSE_KEYWORDS = /^(DEFAULT|MATERIALIZED|ALIAS|CODEC|COMMENT|TTL|EPHEMERAL)\b/i

/**
 * Parse a single column-definition line (i.e. one entry inside the
 * parenthesised column list of a CREATE TABLE statement). Walks the type
 * expression while tracking parenthesis depth — necessary because
 * `Map(LowCardinality(String), String)` contains spaces and commas that would
 * confuse a naive split.
 *
 * Returns `null` for non-column lines (e.g. an `INDEX …` clause).
 */
const parseColumnDefinitionLine = (line: string): EmittedTableColumn | null => {
	const trimmed = Str.replace(/,$/, "")(Str.trim(line))
	if (trimmed.length === 0) return null
	if (/^INDEX\s/i.test(trimmed)) return null

	const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+/.exec(trimmed)
	if (!nameMatch) return null
	const name = nameMatch[1] ?? ""
	const rest = Str.slice(nameMatch[0].length)(trimmed)

	let depth = 0
	let typeEnd = rest.length
	for (let i = 0; i < rest.length; i = Num.increment(i)) {
		const ch = rest[i]
		if (ch === "(") depth = Num.increment(depth)
		else if (ch === ")") depth = Num.decrement(depth)
		else if (ch === " " && depth === 0) {
			const remainder = Str.slice(Num.increment(i))(rest)
			if (COLUMN_CLAUSE_KEYWORDS.test(remainder)) {
				typeEnd = i
				break
			}
		}
	}

	const type = Str.trim(Str.slice(0, typeEnd)(rest))
	if (type.length === 0) return null
	return { name, type }
}

const CREATE_TABLE_HEADER = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/i
const CREATE_MV_HEADER =
	/^CREATE\s+MATERIALIZED\s+VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+TO\s+([A-Za-z_][A-Za-z0-9_]*)\s+AS/i

/**
 * Reconstruct the structural shape of a previously-emitted CREATE TABLE or
 * CREATE MATERIALIZED VIEW statement. Returns `null` for any other shape (so
 * callers can skip miscellaneous statements without crashing).
 *
 * For tables, columns are returned with the same type strings ClickHouse
 * stores in `system.columns.type`, which makes string-equality comparisons
 * sufficient for drift detection.
 */
export const parseEmittedStatement = (sql: string): EmittedStatement | null => {
	const tableMatch = CREATE_TABLE_HEADER.exec(sql)
	if (tableMatch) {
		const name = tableMatch[1] ?? ""
		const openIndex = Option.getOrElse(Str.indexOf("(")(sql), () => -1)
		let depth = 0
		let closeIndex = -1
		for (let i = openIndex; i < sql.length; i = Num.increment(i)) {
			const ch = sql[i]
			if (ch === "(") depth = Num.increment(depth)
			else if (ch === ")") {
				depth = Num.decrement(depth)
				if (depth === 0) {
					closeIndex = i
					break
				}
			}
		}
		if (closeIndex < 0) return null
		const body = Str.slice(Num.increment(openIndex), closeIndex)(sql)
		const columns: EmittedTableColumn[] = []
		let lineDepth = 0
		let lineStart = 0
		const segments: string[] = []
		for (let i = 0; i < body.length; i = Num.increment(i)) {
			const ch = body[i]
			if (ch === "(") lineDepth = Num.increment(lineDepth)
			else if (ch === ")") lineDepth = Num.decrement(lineDepth)
			else if (ch === "," && lineDepth === 0) {
				segments.push(Str.slice(lineStart, i)(body))
				lineStart = Num.increment(i)
			}
		}
		segments.push(Str.slice(lineStart)(body))
		for (const segment of segments) {
			const col = parseColumnDefinitionLine(segment)
			if (col) columns.push(col)
		}
		return { kind: "table", name, columns }
	}

	const mvMatch = CREATE_MV_HEADER.exec(sql)
	if (mvMatch) {
		return {
			kind: "materialized_view",
			name: mvMatch[1] ?? "",
			target: mvMatch[2] ?? "",
		}
	}

	return null
}

/**
 * A column's full definition line, DEFAULT/MATERIALIZED/CODEC/COMMENT/TTL clauses kept, so
 * `ClickHouseSchemaApplyWorkflow` can `ADD COLUMN` a drifted column without losing its default
 * (`parseEmittedStatement` strips them for drift comparison).
 */
export const extractColumnDefinition = (sql: string, columnName: string): string | null => {
	const tableMatch = CREATE_TABLE_HEADER.exec(sql)
	if (!tableMatch) return null

	const openIndex = Option.getOrElse(Str.indexOf("(")(sql), () => -1)
	let depth = 0
	let closeIndex = -1
	for (let i = openIndex; i < sql.length; i = Num.increment(i)) {
		const ch = sql[i]
		if (ch === "(") depth = Num.increment(depth)
		else if (ch === ")") {
			depth = Num.decrement(depth)
			if (depth === 0) {
				closeIndex = i
				break
			}
		}
	}
	if (closeIndex < 0) return null

	const body = Str.slice(Num.increment(openIndex), closeIndex)(sql)
	let lineDepth = 0
	let lineStart = 0
	const segments: string[] = []
	for (let i = 0; i < body.length; i = Num.increment(i)) {
		const ch = body[i]
		if (ch === "(") lineDepth = Num.increment(lineDepth)
		else if (ch === ")") lineDepth = Num.decrement(lineDepth)
		else if (ch === "," && lineDepth === 0) {
			segments.push(Str.slice(lineStart, i)(body))
			lineStart = Num.increment(i)
		}
	}
	segments.push(Str.slice(lineStart)(body))

	for (const segment of segments) {
		const trimmed = Str.trim(Str.replace(/,$/, "")(Str.trim(segment)))
		if (trimmed.length === 0) continue
		if (/^INDEX\s/i.test(trimmed)) continue
		const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+/.exec(trimmed)
		if (!nameMatch) continue
		if (nameMatch[1] === columnName) return trimmed
	}
	return null
}

/** A self-managed copy skips `TINYBIRD_ONLY_DATASOURCES` and every view that writes one. */
export const isSelfManagedDatasource = (ds: ResourceContent): boolean =>
	!TINYBIRD_ONLY_DATASOURCES.has(ds.name)
export const isSelfManagedPipe = (pipe: ResourceContent): boolean =>
	!TINYBIRD_ONLY_DATASOURCES.has(parsePipe(pipe.content).target)

/** Datasources first, then MVs: ClickHouse creates an MV only after its source and target exist. */
export const emitProjectDdl = (
	manifest: {
		readonly datasources: ReadonlyArray<ResourceContent>
		readonly pipes: ReadonlyArray<ResourceContent>
	},
	options?: EmitterOptions,
): ReadonlyArray<string> => {
	const datasourceStatements = Arr.map(
		Arr.filter(manifest.datasources, isSelfManagedDatasource).sort((a, b) =>
			Str.localeCompare(b.name)(a.name),
		),
		(ds) => emitCreateTable(ds, options),
	)

	const mvStatements = Arr.map(
		Arr.filter(manifest.pipes, isSelfManagedPipe).sort((a, b) => Str.localeCompare(b.name)(a.name)),
		(pipe) => emitCreateMaterializedView(pipe, options),
	)

	return [...datasourceStatements, ...mvStatements]
}
