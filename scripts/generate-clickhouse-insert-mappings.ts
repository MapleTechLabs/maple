import { Effect, Schema, Array as Arr, Record as Rec } from "effect"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { format } from "oxfmt"
import { emitJsonPathSpec } from "../packages/domain/src/clickhouse/ddl-emitter"
import { clickHouseSchemaVersion } from "../packages/domain/src/clickhouse/migrations"
import { projectRevision as clickHouseProjectRevision } from "../packages/domain/src/generated/clickhouse-schema"
import {
	gatewaySelfManagedOmittedColumns,
	INGEST_INSERT_DATASOURCES,
	SELF_MANAGED_INSERT_OMITTED_COLUMNS,
	INGEST_WRITTEN_DATASOURCES,
} from "../packages/domain/src/tinybird/ingest-token"
import { buildTinybirdProjectManifest } from "../packages/domain/src/tinybird/project-manifest"

const encodeJsonPretty = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String))

// Datasources the local OTLP ingest path writes.
const OTLP_DATASOURCES = [
	"traces",
	"logs",
	"metrics_sum",
	"metrics_gauge",
	"metrics_histogram",
	"metrics_exponential_histogram",
	"profiles",
] as const

// Browser session ingest, written by local mode too. product_events stays
// hosted-only: locally its browser rows come from product_events_mv.
const SESSION_DATASOURCES = ["session_replays", "session_replay_events", "session_events"] as const

const LOCAL_DATASOURCES = [...OTLP_DATASOURCES, ...SESSION_DATASOURCES] as const

// The hosted gateway's list lives beside its warehouse token (`@maple/domain/tinybird/ingest-token`).
const INGEST_DATASOURCES = INGEST_INSERT_DATASOURCES

// Replaced by the Rust binary with the pinned, escaped org-id string literal.
const ORG_PLACEHOLDER = "__ORG__"

const localOutputPath = fileURLToPath(
	new URL("../packages/local-server/src/schema/local-inserts.json", import.meta.url),
)
const rustOutputPath = fileURLToPath(
	new URL("../apps/ingest/src/clickhouse_insert_mappings.rs", import.meta.url),
)
const checkMode = process.argv.includes("--check")

interface DatasourceMapping {
	readonly table: string
	readonly columns: ReadonlyArray<string>
	readonly selects: ReadonlyArray<string>
	readonly inputSchema: string
}

const manifest = Effect.runSync(buildTinybirdProjectManifest)
const byName = new Map(Arr.map(manifest.datasources, (ds) => [ds.name, ds]))

const localDatasources: Record<string, DatasourceMapping> = {}
for (const name of LOCAL_DATASOURCES) {
	const ds = byName.get(name)
	if (!ds) {
		throw new Error(`local datasource "${name}" not found in Tinybird manifest`)
	}
	localDatasources[name] = buildMapping(name, emitJsonPathSpec(ds))
}

const ingestDatasources: Record<string, DatasourceMapping> = {}
for (const name of INGEST_DATASOURCES) {
	const ds = byName.get(name)
	if (!ds) {
		throw new Error(`ingest datasource "${name}" not found in Tinybird manifest`)
	}
	// The hosted gateway also leaves out the columns a cluster may not have yet.
	ingestDatasources[name] = buildMapping(name, emitJsonPathSpec(ds), gatewaySelfManagedOmittedColumns(name))
}

const renderedLocalSource = `${encodeJsonPretty({
	projectRevision: clickHouseProjectRevision,
	orgPlaceholder: ORG_PLACEHOLDER,
	datasources: localDatasources,
})}\n`
const renderedLocalResult = await format(localOutputPath, renderedLocalSource, {
	printWidth: 110,
	tabWidth: 4,
	useTabs: true,
})
const [firstRenderedLocalResultError] = renderedLocalResult.errors
if (firstRenderedLocalResultError !== undefined) {
	throw new Error(
		`Failed to format generated local insert mappings: ${firstRenderedLocalResultError.message}`,
	)
}
const renderedLocal = renderedLocalResult.code

const renderedRust = renderRustMappings(clickHouseProjectRevision, ingestDatasources)

let existingLocal = ""
try {
	existingLocal = readFileSync(localOutputPath, "utf8")
} catch {
	existingLocal = ""
}

let existingRust = ""
try {
	existingRust = readFileSync(rustOutputPath, "utf8")
} catch {
	existingRust = ""
}

if (checkMode) {
	let ok = true
	if (existingLocal !== renderedLocal) {
		console.error("local-inserts.json is out of date. Run `bun run clickhouse:schema`.")
		ok = false
	}
	if (existingRust !== renderedRust) {
		console.error("clickhouse_insert_mappings.rs is out of date. Run `bun run clickhouse:schema`.")
		ok = false
	}
	if (!ok) {
		process.exit(1)
	}
	console.log(
		`ClickHouse insert mappings are up to date (${clickHouseProjectRevision}, ${LOCAL_DATASOURCES.length} local datasources, ${INGEST_DATASOURCES.length} ingest datasources).`,
	)
} else {
	mkdirSync(dirname(localOutputPath), { recursive: true })
	writeFileSync(localOutputPath, renderedLocal)
	mkdirSync(dirname(rustOutputPath), { recursive: true })
	writeFileSync(rustOutputPath, renderedRust)
	console.log(
		`Wrote ClickHouse insert mappings (${clickHouseProjectRevision}, ${LOCAL_DATASOURCES.length} local datasources, ${INGEST_DATASOURCES.length} ingest datasources).`,
	)
}

function buildMapping(
	table: string,
	spec: ReadonlyArray<{
		column: string
		type: string
		jsonPath: string | null
		hasDefaultExpression: boolean
	}>,
	gatewayOmitted: ReadonlySet<string> = new Set(),
): DatasourceMapping {
	const columns: string[] = []
	const selects: string[] = []
	const inputFields: string[] = []
	// Two columns can map to the same JSON leaf (e.g. logs `Timestamp` and
	// `TimestampTime` both read `$.timestamp`). The `format()` structure must
	// declare each leaf once, and the SELECT reads it once per target column.
	// A repeated read is cast to its target column's type: ClickHouse 25.x's
	// `input()` rejects reading one raw input column twice, even under an alias
	// ("Cannot add column timestamp"), which dropped every log batch on a
	// self-managed ClickHouse. The cast is the conversion the insert does anyway.
	const seenLeaves = new Set<string>()

	for (const { column, type, jsonPath, hasDefaultExpression } of spec) {
		if (column === "OrgId") {
			// Single-tenant local mode pins OrgId; never extracted from JSON.
			columns.push(column)
			selects.push(ORG_PLACEHOLDER)
			continue
		}
		const isComputedIdentityPath = jsonPath === `$.${column}` || jsonPath === `$.${column}[:]`
		if (
			jsonPath === null ||
			(hasDefaultExpression && isComputedIdentityPath) ||
			SELF_MANAGED_INSERT_OMITTED_COLUMNS.has(column) ||
			gatewayOmitted.has(column)
		) {
			// No JSON path, a computed DEFAULT column the gateway never emits, or one it leaves
			// out for self-managed clusters. Omit it so ClickHouse/Tinybird computes the default expression.
			continue
		}
		const leaf = jsonLeaf(table, column, jsonPath)
		columns.push(column)
		selects.push(seenLeaves.has(leaf) ? `CAST(${leaf} AS ${type})` : leaf)
		if (!seenLeaves.has(leaf)) {
			seenLeaves.add(leaf)
			inputFields.push(`${leaf} ${type}`)
		}
	}

	return { table, columns, selects, inputSchema: Arr.join(inputFields, ", ") }
}

function jsonLeaf(table: string, column: string, jsonPath: string): string {
	// Accept `$.field` and `$.field[:]` (array). Anything else is a nested or
	// expression path we don't auto-map for local ingest.
	const field = /^\$\.([A-Za-z_][A-Za-z0-9_]*)(\[:\])?$/.exec(jsonPath)?.[1]
	if (field === undefined) {
		throw new Error(
			`Unsupported jsonPath "${jsonPath}" for ${table}.${column}; generator only handles top-level $.field and $.field[:] paths.`,
		)
	}
	return field
}

function renderRustMappings(revision: string, datasources: Record<string, DatasourceMapping>): string {
	const entries = Rec.toEntries(datasources)
	const lines: string[] = [
		"// This file is generated by scripts/generate-clickhouse-insert-mappings.ts",
		"// Do not edit manually.",
		"",
		`pub const PROJECT_REVISION: &str = ${rustString(revision)};`,
		`// Gate for BYO-ClickHouse ingest readiness — the migration version, NOT the`,
		`// Tinybird-coupled PROJECT_REVISION. Compared against`,
		`// org_clickhouse_settings.schema_version. See @maple/domain/clickhouse`,
		`// clickHouseSchemaVersion.`,
		`pub const SCHEMA_VERSION: &str = ${rustString(clickHouseSchemaVersion)};`,
		`pub const ORG_PLACEHOLDER: &str = ${rustString(ORG_PLACEHOLDER)};`,
		"",
		"#[derive(Debug)]",
		"pub struct InsertMapping {",
		"    pub datasource: &'static str,",
		"    pub table: &'static str,",
		"    pub columns: &'static [&'static str],",
		"    pub selects: &'static [&'static str],",
		"    pub input_schema: &'static str,",
		"}",
		"",
		"pub const DATASOURCES: &[InsertMapping] = &[",
	]
	for (const [datasource, mapping] of entries) {
		lines.push("    InsertMapping {")
		lines.push(`        datasource: ${rustString(datasource)},`)
		lines.push(`        table: ${rustString(mapping.table)},`)
		lines.push(`        columns: ${rustStringArray(mapping.columns)},`)
		lines.push(`        selects: ${rustStringArray(mapping.selects)},`)
		lines.push(`        input_schema: ${rustString(mapping.inputSchema)},`)
		lines.push("    },")
	}
	lines.push("];")
	lines.push("")
	lines.push("// Datasources the gateway's append-only warehouse token covers.")
	lines.push(
		`pub const APPEND_TOKEN_DATASOURCES: &[&str] = ${rustStringArray([...INGEST_WRITTEN_DATASOURCES])};`,
	)
	lines.push("")
	lines.push("pub fn mapping_for(datasource: &str) -> Option<&'static InsertMapping> {")
	lines.push("    match datasource {")
	Arr.forEach(entries, ([datasource], index) => {
		lines.push(`        ${rustString(datasource)} => Some(&DATASOURCES[${index}]),`)
	})
	lines.push("        _ => None,")
	lines.push("    }")
	lines.push("}")
	lines.push("")
	return `${Arr.join(lines, "\n")}\n`
}

function rustString(value: string): string {
	return encodeJsonString(value)
}

function rustStringArray(values: ReadonlyArray<string>): string {
	return `&[${Arr.join(Arr.map(values, rustString), ", ")}]`
}
