// Per-datasource INSERT templates for the embedded chDB, built from the
// generated `local-inserts.json` so the snake_case NDJSON the OTLP encoders
// emit maps to the PascalCase table columns with zero divergence.

import insertMappings from "./schema/local-inserts.json"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

interface DatasourceMapping {
	readonly table: string
	readonly columns: ReadonlyArray<string>
	readonly selects: ReadonlyArray<string>
	readonly inputSchema: string
}
interface InsertMappingsFile {
	readonly orgPlaceholder: string
	readonly datasources: Record<string, DatasourceMapping>
}

const mappings = insertMappings as InsertMappingsFile

/** Escape a value for a single-quoted ClickHouse SQL string literal. */
const escapeSqlLiteral = (value: string): string => Str.replace(/[\\']/g, "\\$&")(value)

interface InsertTemplate {
	/** `INSERT INTO <table> (<columns>) `, in front of `select`. */
	readonly insert: string
	readonly select: string
	readonly suffix: string
}

const templates: Map<string, InsertTemplate> = (() => {
	const orgLiteral = `'${escapeSqlLiteral(LOCAL_ORG_ID)}'`
	const out = new Map<string, InsertTemplate>()
	for (const [name, mapping] of Rec.toEntries(mappings.datasources)) {
		// Pin OrgId to the local tenant; every other select references a column
		// produced by the format() table function.
		const selects = Arr.map(mapping.selects, (s) => (s === mappings.orgPlaceholder ? orgLiteral : s))
		out.set(name, {
			insert: `INSERT INTO ${mapping.table} (${Arr.join(mapping.columns, ", ")}) `,
			select: `SELECT ${Arr.join(selects, ", ")} FROM format(JSONEachRow, '${mapping.inputSchema}', '`,
			suffix: "')",
		})
	}
	return out
})()

/**
 * Build an `INSERT … SELECT … FROM format(JSONEachRow, '<schema>', '<data>')`
 * statement for one datasource's NDJSON batch.
 */
export function buildInsertSql(datasource: string, ndjson: string): string {
	const template = templateFor(datasource)
	return `${template.insert}${template.select}${escapeSqlLiteral(ndjson)}${template.suffix}`
}

/** The reading half of {@link buildInsertSql}: fails on a row the insert could not read, and writes nothing. */
export function buildRowCheckSql(datasource: string, ndjson: string): string {
	const template = templateFor(datasource)
	return `${template.select}${escapeSqlLiteral(ndjson)}${template.suffix} FORMAT Null`
}

/**
 * Escaped payload per statement. Every insert pays for planning all the views on its
 * table, whatever its size, so fewer and larger statements are much cheaper. Bounded
 * because one statement blocks the JS thread and holds its rows in memory several
 * times over; far below `MAX_QUERY_SIZE_BYTES`, the engine's own limit.
 */
export const MAX_ESCAPED_PAYLOAD_BYTES = 4_000_000

export interface InsertStatement {
	readonly sql: string
	readonly rowCount: number
}

interface EscapedLine {
	readonly text: string
	readonly bytes: number
}

/** Whether `datasource` has an insert mapping; the builders below throw for one that does not. */
export const hasInsertTemplate = (datasource: string): boolean => templates.has(datasource)

const templateFor = (datasource: string): InsertTemplate => {
	const template = templates.get(datasource)
	if (!template) throw new Error(`no insert mapping for datasource '${datasource}'`)
	return template
}

const escapeLines = (ndjson: string): EscapedLine[] => {
	const out: EscapedLine[] = []
	for (const line of Str.split("\n")(ndjson)) {
		if (line.length === 0) continue
		// Escaping is per-character, so escaping line-by-line and joining with
		// "\n" is identical to escaping the whole batch at once.
		const text = escapeSqlLiteral(line)
		out.push({ text, bytes: Num.increment(Buffer.byteLength(text, "utf8")) })
	}
	return out
}

const splitLines = (
	template: InsertTemplate,
	lines: ReadonlyArray<EscapedLine>,
	maxPayloadBytes: number,
): InsertStatement[] => {
	const out: InsertStatement[] = []
	let chunk: string[] = []
	let chunkBytes = 0
	const flush = () => {
		if (chunk.length === 0) return
		out.push({
			sql: `${template.insert}${template.select}${Arr.join(chunk, "\n")}${template.suffix}`,
			rowCount: chunk.length,
		})
		chunk = []
		chunkBytes = 0
	}
	for (const line of lines) {
		if (chunkBytes > 0 && Num.sum(chunkBytes, line.bytes) > maxPayloadBytes) flush()
		chunk.push(line.text)
		chunkBytes = Num.sum(chunkBytes, line.bytes)
	}
	flush()
	return out
}

/**
 * Like {@link buildInsertSql}, but splits the NDJSON batch on line boundaries
 * into as many statements as needed so each stays under
 * {@link MAX_ESCAPED_PAYLOAD_BYTES}. A single line larger than the budget is emitted as its own statement
 * (never split mid-line) — that case is what `Chdb.open`'s
 * `SET max_query_size` (`MAX_QUERY_SIZE_BYTES`) exists for.
 */
export function buildInsertStatements(
	datasource: string,
	ndjson: string,
	maxPayloadBytes = MAX_ESCAPED_PAYLOAD_BYTES,
): InsertStatement[] {
	return Arr.map(
		buildBatchedInsertStatements(datasource, [{ owner: undefined, ndjson }], maxPayloadBytes),
		({ sql, rowCount }) => ({
			sql,
			rowCount,
		}),
	)
}

/** The rows of one batch inside a {@link BatchedInsertStatement}. */
export interface InsertStatementPart<Owner> {
	readonly owner: Owner
	readonly rowCount: number
}

export interface BatchedInsertStatement<Owner> extends InsertStatement {
	readonly parts: ReadonlyArray<InsertStatementPart<Owner>>
}

/**
 * {@link buildInsertStatements} for several batches of one datasource. Each
 * statement holds whole batches, so a failed insert names exactly the batches
 * it carried. A batch over the budget gets statements of its own, split the
 * way {@link buildInsertStatements} splits it.
 */
export function buildBatchedInsertStatements<Owner>(
	datasource: string,
	batches: ReadonlyArray<{ readonly owner: Owner; readonly ndjson: string }>,
	maxPayloadBytes = MAX_ESCAPED_PAYLOAD_BYTES,
): BatchedInsertStatement<Owner>[] {
	const template = templateFor(datasource)
	const out: BatchedInsertStatement<Owner>[] = []
	let data: string[] = []
	let parts: InsertStatementPart<Owner>[] = []
	let rowCount = 0
	let bytes = 0
	const flush = () => {
		if (parts.length === 0) return
		out.push({
			sql: `${template.insert}${template.select}${Arr.join(data, "\n")}${template.suffix}`,
			rowCount,
			parts,
		})
		data = []
		parts = []
		rowCount = 0
		bytes = 0
	}
	for (const { owner, ndjson } of batches) {
		const lines = escapeLines(ndjson)
		if (lines.length === 0) continue
		const batchBytes = Arr.reduce(lines, 0, (total, line) => Num.sum(total, line.bytes))
		if (batchBytes > maxPayloadBytes) {
			flush()
			for (const statement of splitLines(template, lines, maxPayloadBytes))
				out.push({ ...statement, parts: [{ owner, rowCount: statement.rowCount }] })
			continue
		}
		if (Num.sum(bytes, batchBytes) > maxPayloadBytes) flush()
		data.push(
			Arr.join(
				Arr.map(lines, (line) => line.text),
				"\n",
			),
		)
		parts.push({ owner, rowCount: lines.length })
		rowCount = Num.sum(rowCount, lines.length)
		bytes = Num.sum(bytes, batchBytes)
	}
	flush()
	return out
}
