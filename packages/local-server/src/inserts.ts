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
	readonly prefix: string
	readonly suffix: string
}

const templates: Map<string, InsertTemplate> = (() => {
	const orgLiteral = `'${escapeSqlLiteral(LOCAL_ORG_ID)}'`
	const out = new Map<string, InsertTemplate>()
	for (const [name, mapping] of Rec.toEntries(mappings.datasources)) {
		// Pin OrgId to the local tenant; every other select references a column
		// produced by the format() table function.
		const selects = Arr.map(mapping.selects, (s) => (s === mappings.orgPlaceholder ? orgLiteral : s))
		const prefix =
			`INSERT INTO ${mapping.table} (${Arr.join(mapping.columns, ", ")}) ` +
			`SELECT ${Arr.join(selects, ", ")} FROM format(JSONEachRow, '${mapping.inputSchema}', '`
		out.set(name, { prefix, suffix: "')" })
	}
	return out
})()

/**
 * Build an `INSERT … SELECT … FROM format(JSONEachRow, '<schema>', '<data>')`
 * statement for one datasource's NDJSON batch.
 */
export function buildInsertSql(datasource: string, ndjson: string): string {
	const template = templateFor(datasource)
	return `${template.prefix}${escapeSqlLiteral(ndjson)}${template.suffix}`
}

/**
 * Escaped payload of a statement that several exports share. A failed one is retried export
 * by export, so its size also bounds how many retries block the JS thread.
 */
export const MAX_ESCAPED_PAYLOAD_BYTES = 200_000

/**
 * Escaped payload per statement of one export too large to share. Every insert pays for
 * planning all the views on its table, whatever its size, so fewer and larger statements
 * are much cheaper. Bounded because a statement holds its rows in memory several times over.
 */
export const MAX_LARGE_PAYLOAD_BYTES = 4_000_000

export interface InsertStatement {
	readonly sql: string
	readonly rowCount: number
}

/** Whether `datasource` has an insert mapping; the builders below throw for one that does not. */
export const hasInsertTemplate = (datasource: string): boolean => templates.has(datasource)

const templateFor = (datasource: string): InsertTemplate => {
	const template = templates.get(datasource)
	if (!template) throw new Error(`no insert mapping for datasource '${datasource}'`)
	return template
}

/** Escaped rows of one statement. */
interface Payload {
	readonly text: string
	readonly bytes: number
	readonly rowCount: number
}

const escapeLines = (ndjson: string): Payload[] => {
	const out: Payload[] = []
	for (const line of Str.split("\n")(ndjson)) {
		if (line.length === 0) continue
		// Escaping is per-character, so escaping line-by-line and joining with
		// "\n" is identical to escaping the whole batch at once.
		const text = escapeSqlLiteral(line)
		out.push({ text, bytes: Num.increment(Buffer.byteLength(text, "utf8")), rowCount: 1 })
	}
	return out
}

/** Joins consecutive payloads while they stay under `maxBytes`; one larger than that stays alone. */
const joinPayloads = (payloads: ReadonlyArray<Payload>, maxBytes: number): Array<ReadonlyArray<Payload>> => {
	const out: Payload[][] = []
	let bytes = 0
	for (const payload of payloads) {
		const last = out.at(-1)
		if (last === undefined || Num.sum(bytes, payload.bytes) > maxBytes) {
			out.push([payload])
			bytes = payload.bytes
		} else {
			last.push(payload)
			bytes = Num.sum(bytes, payload.bytes)
		}
	}
	return out
}

const joined = (payloads: ReadonlyArray<Payload>): Payload => ({
	text: Arr.join(
		Arr.map(payloads, ({ text }) => text),
		"\n",
	),
	bytes: Arr.reduce(payloads, 0, (total, { bytes }) => Num.sum(total, bytes)),
	rowCount: Arr.reduce(payloads, 0, (total, { rowCount }) => Num.sum(total, rowCount)),
})

const toStatement = (template: InsertTemplate, { text, rowCount }: Payload): InsertStatement => ({
	sql: `${template.prefix}${text}${template.suffix}`,
	rowCount,
})

/**
 * Like {@link buildInsertSql}, but splits the NDJSON batch on line boundaries
 * into as many statements as needed so each stays under
 * {@link MAX_ESCAPED_PAYLOAD_BYTES}. A single line larger than the budget is emitted as its own
 * statement (never split mid-line) — that case is what `Chdb.open`'s
 * `SET max_query_size` (`MAX_QUERY_SIZE_BYTES`) exists for.
 */
export function buildInsertStatements(datasource: string, ndjson: string): InsertStatement[] {
	const template = templateFor(datasource)
	return Arr.map(joinPayloads(escapeLines(ndjson), MAX_ESCAPED_PAYLOAD_BYTES), (payloads) =>
		toStatement(template, joined(payloads)),
	)
}

/** The rows of one batch inside a {@link BatchedInsertStatement}. */
export interface InsertStatementPart<Owner> {
	readonly owner: Owner
	readonly rowCount: number
}

export interface BatchedInsertStatement<Owner> extends InsertStatement {
	readonly parts: ReadonlyArray<InsertStatementPart<Owner>>
	/** The same rows in statements of at most {@link MAX_ESCAPED_PAYLOAD_BYTES}, when they need several. */
	readonly smaller?: () => ReadonlyArray<InsertStatement>
}

/**
 * {@link buildInsertStatements} for several batches of one datasource. Each
 * statement holds whole batches, so a failed insert names exactly the batches
 * it carried. A batch over the budget gets statements of its own, of up to
 * {@link MAX_LARGE_PAYLOAD_BYTES} and with {@link BatchedInsertStatement.smaller} to fall back to.
 */
export function buildBatchedInsertStatements<Owner>(
	datasource: string,
	batches: ReadonlyArray<{ readonly owner: Owner; readonly ndjson: string }>,
): BatchedInsertStatement<Owner>[] {
	const template = templateFor(datasource)
	const out: BatchedInsertStatement<Owner>[] = []
	let data: string[] = []
	let parts: InsertStatementPart<Owner>[] = []
	let rowCount = 0
	let bytes = 0
	const flush = () => {
		if (parts.length === 0) return
		out.push({ sql: `${template.prefix}${Arr.join(data, "\n")}${template.suffix}`, rowCount, parts })
		data = []
		parts = []
		rowCount = 0
		bytes = 0
	}
	for (const { owner, ndjson } of batches) {
		const lines = escapeLines(ndjson)
		if (lines.length === 0) continue
		const batchBytes = Arr.reduce(lines, 0, (total, line) => Num.sum(total, line.bytes))
		if (batchBytes > MAX_ESCAPED_PAYLOAD_BYTES) {
			flush()
			// Large statements end where small ones do, so `smaller` splits as an export of small ones.
			const small = Arr.map(joinPayloads(lines, MAX_ESCAPED_PAYLOAD_BYTES), joined)
			for (const pieces of joinPayloads(small, MAX_LARGE_PAYLOAD_BYTES)) {
				const statement = toStatement(template, joined(pieces))
				out.push({
					...statement,
					parts: [{ owner, rowCount: statement.rowCount }],
					...(pieces.length > 1 && {
						smaller: () => Arr.map(pieces, (piece) => toStatement(template, piece)),
					}),
				})
			}
			continue
		}
		if (Num.sum(bytes, batchBytes) > MAX_ESCAPED_PAYLOAD_BYTES) flush()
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
