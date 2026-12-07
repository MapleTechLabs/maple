// BOUNDARY-FILE: This module intentionally carries opaque values; callers decode them before domain use.
// Shared plumbing for the ClickHouse-backed e2e tests.
//
// Both suites need the same three things: connection settings from the CI job's
// env, a raw HTTP exec, and a database with every migration replayed into it.
// Gated on `CLICKHOUSE_E2E=1` so a plain `bun run test` never reaches for a
// server that isn't running.

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { MAPLE_AI_STAMP_ATTRS } from "@maple/domain/gen-ai"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"

export const clickhouseE2eEnabled = process.env.CLICKHOUSE_E2E === "1"
export const clickhouseUrl = process.env.CLICKHOUSE_E2E_URL ?? "http://127.0.0.1:8123"
export const clickhouseUser = process.env.CLICKHOUSE_E2E_USER ?? "maple"
export const clickhousePassword = process.env.CLICKHOUSE_E2E_PASSWORD ?? "maple"

/**
 * Walk up to the workspace root instead of counting `../` segments. A fixed
 * depth silently breaks the moment this file moves — which is exactly what
 * happened when it moved out of src/lib — and nothing but a live ClickHouse
 * run catches it, because the path is only built at runtime.
 */
const findRepoRoot = (): string => {
	let dir = dirname(fileURLToPath(import.meta.url))
	while (!existsSync(join(dir, "turbo.json"))) {
		const parent = dirname(dir)
		if (parent === dir)
			throw new Error("Could not locate the workspace root: no turbo.json above this file")
		dir = parent
	}
	return dir
}

const repoRoot = findRepoRoot()
const clickhouseTemplateDb = process.env.CLICKHOUSE_E2E_TEMPLATE_DB

interface TemplateObject {
	readonly name: string
	readonly engine: string
	readonly create_table_query: string
}

let templateObjectsPromise: Promise<ReadonlyArray<TemplateObject>> | undefined

const loadTemplateObjects = (templateDb: string): Promise<ReadonlyArray<TemplateObject>> => {
	templateObjectsPromise ??= clickhouseExec(
		`SELECT name, engine, create_table_query FROM system.tables WHERE database = '${templateDb}' FORMAT JSONEachRow`,
		"default",
	).then((body) => {
		const objects: Array<TemplateObject> = []
		for (const line of Str.split("\n")(body)) {
			const trimmed = Str.trim(line)
			if (trimmed.length === 0) continue
			const parsed: unknown = JSON.parse(trimmed)
			if (typeof parsed !== "object" || parsed === null) continue
			const name = Reflect.get(parsed, "name")
			const engine = Reflect.get(parsed, "engine")
			const create_table_query = Reflect.get(parsed, "create_table_query")
			if (
				typeof name !== "string" ||
				typeof engine !== "string" ||
				typeof create_table_query !== "string" ||
				Str.startsWith(".inner")(name)
			) {
				continue
			}
			objects.push({ name, engine, create_table_query })
		}
		return objects
	})
	return templateObjectsPromise
}

const runBatched = async <T>(
	items: ReadonlyArray<T>,
	concurrency: number,
	fn: (item: T) => Promise<void>,
): Promise<void> => {
	for (const batch of Arr.chunksOf(items, concurrency)) {
		await Promise.all(Arr.map(batch, fn))
	}
}

/**
 * Clones the exact tables, views, materialized views, and migration bookkeeping tables
 * produced by a single `clickhouse-cli apply` run into `database`. Cuts per-suite setup
 * from ~42s (replaying ~99 sequential migrations) to ~1s while preserving the exact DDL.
 */
const cloneFromTemplate = async (templateDb: string, database: string): Promise<void> => {
	const objects = await loadTemplateObjects(templateDb)
	const tables = Arr.filter(objects, (o) => o.engine !== "View" && o.engine !== "MaterializedView")
	const views = Arr.filter(objects, (o) => o.engine === "View")
	const materializedViews = Arr.filter(objects, (o) => o.engine === "MaterializedView")
	const applyObject = async (obj: TemplateObject): Promise<void> => {
		const ddl = Str.replaceAll(templateDb, database)(obj.create_table_query)
		await clickhouseExec(ddl, database)
	}
	await runBatched(tables, 8, applyObject)
	await runBatched(views, 8, applyObject)
	await runBatched(materializedViews, 8, applyObject)
	const tableNames = new Set(Arr.map(tables, (t) => t.name))
	for (const bookkeeping of ["_maple_schema_migrations", "_maple_schema_features"]) {
		if (tableNames.has(bookkeeping)) {
			await clickhouseExec(
				`INSERT INTO \`${database}\`.\`${bookkeeping}\` SELECT * FROM \`${templateDb}\`.\`${bookkeeping}\``,
				database,
			)
		}
	}
}

/** Unique per suite so parallel test files never share (or drop) a database. */
export const uniqueDatabase = (prefix: string): string =>
	`${prefix}_${Date.now()}_${Str.slice(0, 8)(SecureRandom.uuidV4Unsafe())}`

export const clickhouseExec = async (
	sql: string,
	targetDatabase = "default",
	settings: Record<string, string> = {},
): Promise<string> => {
	const query = new URLSearchParams({ database: targetDatabase, ...settings })
	const response = await fetch(`${Str.replace(/\/$/, "")(clickhouseUrl)}/?${query.toString()}`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"Content-Type": "text/plain",
			"X-ClickHouse-User": clickhouseUser,
			"X-ClickHouse-Key": clickhousePassword,
			"X-ClickHouse-Database": targetDatabase,
		},
		body: sql,
	})
	const body = await response.text()
	if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${Str.slice(0, 500)(body)}`)
	return body
}

/**
 * Replay the real migration set through the shipped CLI rather than a test-only
 * DDL copy — the point is to validate against the schema customers get.
 */
export const applyRealMigrations = async (database: string): Promise<void> => {
	if (
		clickhouseTemplateDb !== undefined &&
		clickhouseTemplateDb !== "" &&
		database !== clickhouseTemplateDb
	) {
		await cloneFromTemplate(clickhouseTemplateDb, database)
		return
	}
	const child = spawn(
		"bun",
		[
			"run",
			"--cwd",
			"packages/clickhouse-cli",
			"start",
			"apply",
			`--url=${clickhouseUrl}`,
			`--user=${clickhouseUser}`,
			`--password=${clickhousePassword}`,
			`--database=${database}`,
		],
		{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
	)
	let stdout = ""
	let stderr = ""
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk
	})
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk
	})
	const exitCode = await new Promise<number>((resolve, reject) => {
		child.once("error", reject)
		child.once("close", (code) => resolve(code ?? 1))
	})
	if (exitCode !== 0) throw new Error(`Migration CLI failed (${exitCode}): ${stderr || stdout}`)
}

export interface DescribedColumn {
	readonly name: string
	readonly type: string
}

/**
 * Settings that make a modern local/CI ClickHouse type-check as strictly as the
 * warehouse we actually run on.
 *
 * This is load-bearing, and it is not a nicety. Managed Tinybird is ClickHouse
 * **24.12** with `use_variant_as_common_type = 0`, so a `Float64`/`UInt64`
 * mismatch is a hard `NO_COMMON_TYPE`. ClickHouse 26.2 — what the CI service
 * container and `docker-compose.development.yml` run — defaults that setting ON
 * and quietly resolves the same expression to `Variant(Float64, UInt64)`.
 *
 * Without this pin the sweep passes on the exact expression that took prod down,
 * which was measured, not assumed: reverting the fix left all 82 shapes green
 * until the setting was applied.
 */
export const ANALYZER_STRICTNESS: Record<string, string> = {
	use_variant_as_common_type: "0",
} satisfies Record<string, string>

/**
 * Run a query through ClickHouse's analyzer without reading a row.
 *
 * `DESCRIBE (SELECT …)` type-checks the whole query — it is what surfaces
 * `NO_COMMON_TYPE`, `ILLEGAL_TYPE_OF_ARGUMENT` and unknown identifiers — and
 * returns each output column's resolved type, which is the only way to tell from
 * the outside that a column arrives as a 64-bit integer.
 */
export const describeQuery = async (
	sql: string,
	database: string,
): Promise<ReadonlyArray<DescribedColumn>> => {
	const body = await clickhouseExec(
		`DESCRIBE (\n${sql}\n) FORMAT TabSeparated`,
		database,
		ANALYZER_STRICTNESS,
	)
	return Arr.map(
		Arr.filter(Str.split("\n")(body), (line) => Str.trim(line).length > 0),
		(line) => {
			const [name, type] = Str.split("\t")(line)
			return { name: name ?? "", type: type ?? "" }
		},
	)
}

/**
 * ClickHouse's JSON formats render 64-bit integers as JSON *strings* by default
 * so they survive the round trip intact. The production read paths pin
 * `output_format_json_quote_64bit_integers=0` for wire parity with the Tinybird
 * SDK (see `BackendDialect.unquote64BitIntegers`), but a row schema must still
 * accept BOTH shapes — the setting is a per-request knob that a restricted
 * gateway or `readonly=1` BYO cluster can refuse. `CH.CHNumber` accepts both.
 */
export const isSixtyFourBitInt = (type: string): boolean => /\b(?:U?Int64|U?Int128|U?Int256)\b/.test(type)

/**
 * A row shaped like JSON-format output for the described columns.
 * `quote64Bit: true` models the ClickHouse default wire shape (64-bit ints as
 * strings); `false` models the unquoted shape the production client pins.
 */
export const syntheticRow = (
	columns: ReadonlyArray<DescribedColumn>,
	opts: { readonly quote64Bit: boolean } = { quote64Bit: true },
): Record<string, unknown> => {
	const row: Record<string, unknown> = {}
	for (const column of columns) {
		row[column.name] = sampleValue(column.type, opts.quote64Bit)
	}
	return row
}

/** Output columns the analyzer resolved as `Nullable(...)`. */
export const nullableColumns = (columns: ReadonlyArray<DescribedColumn>): ReadonlyArray<DescribedColumn> =>
	Arr.filter(columns, (column) => Str.startsWith("Nullable(")(column.type))

/**
 * The same row with one column set to `null`.
 *
 * `sampleValue` strips the `Nullable(...)` wrapper before picking a value, so
 * the ordinary synthetic row never contains a null and a row schema that cannot
 * decode one passes the sweep unchallenged. A query whose SELECT the builder
 * typed non-nullably while ClickHouse resolved it as `Nullable` is a 500 on the
 * first row that actually comes back null.
 */
export const rowWithNull = (row: Record<string, unknown>, columnName: string): Record<string, unknown> => ({
	...row,
	[columnName]: null,
})

const sampleValue = (type: string, quote64Bit: boolean): unknown => {
	// `min(FirstSeen)` over a `SimpleAggregateFunction(min, DateTime)` column keeps
	// that type in DESCRIBE, but its wire value is the plain DateTime.
	const inner = Str.replace(
		/^(?:Nullable|LowCardinality)\((.*)\)$/,
		"$1",
	)(Str.replace(/^SimpleAggregateFunction\([^,]+,\s*(.*)\)$/, "$1")(type))
	if (Str.startsWith("Array(")(inner)) return []
	if (Str.startsWith("Map(")(inner)) return {}
	if (Str.startsWith("Tuple(")(inner)) return []
	// The whole point: 64-bit ints can come over the wire quoted or not.
	if (isSixtyFourBitInt(inner)) return quote64Bit ? "1" : 1
	if (/^(?:U?Int|Float|Decimal|Bool)/.test(inner)) return 1
	if (/^(?:Date|DateTime)/.test(inner)) return "2026-01-01 00:00:00"
	return ""
}

/**
 * 64-bit output columns that carry *identity* (hashes, ids, fingerprints) must
 * be `toString()`-wrapped in the SELECT: with the unquoted wire format a value
 * above 2^53 would be silently corrupted by JS number parsing. Magnitude
 * columns (counts, sums, quantiles) are exempt — precision loss at that scale
 * is the long-standing managed-Tinybird contract.
 */
export const looksLikeIdentityColumn = (name: string): boolean =>
	/hash|fingerprint/i.test(name) || /(?:_id|Id)$/.test(name) || /^id$/i.test(name)

/**
 * What the ingest gateway stamps on a span it classifies
 * (`apps/ingest/src/ai_session/facts.rs`, `usage.rs`), spelled out per seed as
 * the gateway would have written it: `ai_trace_index_mv` reads these and
 * nothing else, so a seed without them materializes as neither a call nor a
 * tool. Seeds keep their dialect attributes so detail reads see whole spans.
 * `usage` is input, cache read, cache write, output, reasoning; a zero bucket
 * is left out, as the gateway leaves it out.
 */
export const aiGatewayStamps = (facts: {
	readonly llmCall?: boolean
	readonly toolCall?: boolean
	readonly error?: boolean
	readonly model?: string
	readonly agentName?: string
	readonly toolName?: string
	readonly responseId?: string
	readonly toolDescription?: string
	readonly toolErrorResult?: string
	readonly usage?: readonly [number, number, number, number, number]
	readonly cost?: string
}): Readonly<Record<string, string>> => {
	const usage = Arr.map(
		[
			MAPLE_AI_STAMP_ATTRS.inputTokens,
			MAPLE_AI_STAMP_ATTRS.cacheReadTokens,
			MAPLE_AI_STAMP_ATTRS.cacheWriteTokens,
			MAPLE_AI_STAMP_ATTRS.outputTokens,
			MAPLE_AI_STAMP_ATTRS.reasoningTokens,
		],
		(key, index): readonly [string, string | undefined] => {
			const count = facts.usage?.[index] ?? 0
			return [key, count > 0 ? String(count) : undefined]
		},
	)
	const entries: ReadonlyArray<readonly [string, string | undefined]> = [
		[MAPLE_AI_STAMP_ATTRS.llmCall, facts.llmCall ? "1" : "0"],
		[MAPLE_AI_STAMP_ATTRS.model, facts.model],
		[MAPLE_AI_STAMP_ATTRS.agentName, facts.agentName],
		[MAPLE_AI_STAMP_ATTRS.toolName, facts.toolName],
		[MAPLE_AI_STAMP_ATTRS.responseId, facts.responseId],
		[MAPLE_AI_STAMP_ATTRS.toolDescription, facts.toolDescription],
		[MAPLE_AI_STAMP_ATTRS.toolErrorResult, facts.toolErrorResult],
		[MAPLE_AI_STAMP_ATTRS.cost, facts.cost],
		[MAPLE_AI_STAMP_ATTRS.toolCall, facts.toolCall ? "1" : undefined],
		[MAPLE_AI_STAMP_ATTRS.error, facts.error ? "1" : undefined],
		...usage,
	]
	return Rec.fromEntries(
		Arr.filter(entries, (entry): entry is readonly [string, string] => entry[1] !== undefined),
	)
}
