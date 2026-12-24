/**
 * Runtime ClickHouse capabilities discovered from the warehouse that will
 * execute a query. These are deliberately evidence-based: a server version is
 * useful context, but an optimization is enabled only when the matching live
 * column/index is present.
 */
import { Schema, Array as Arr, String as Str, Option, Predicate } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"

export type WarehouseSearchFeature =
	| "logs.body.tokenbf"
	| "logs.body.text"
	| "logs.attributes.bloom"
	| "logs.attributes.text"
	| "traces.attributes.bloom"
	| "traces.attributes.text"

export interface WarehouseIndexCapability {
	readonly table: string
	readonly name: string
	readonly type: string
	readonly expression: string
}

export interface WarehouseCapabilities {
	readonly serverVersion: string | undefined
	readonly features: ReadonlySet<WarehouseSearchFeature>
	readonly columns: ReadonlySet<string>
	readonly indexes: ReadonlyMap<string, WarehouseIndexCapability>
	readonly fullTextSearchSetting: "enabled" | "available" | "unavailable"
	readonly metadataAvailable: boolean
	/** Optional tables the columns probe looked for and positively did not find. */
	readonly absentTables: ReadonlySet<string>
}

export interface WarehouseIndexMetadataRow {
	readonly table: string
	readonly name: string
	readonly type: string
	readonly expression?: string
	readonly expr?: string
}

export interface WarehouseColumnMetadataRow {
	readonly table: string
	readonly name: string
}

export interface WarehouseSettingMetadataRow {
	readonly name: string
	readonly value: string | number
}

export const WarehouseVersionMetadataSchema = Schema.Array(Schema.Struct({ version: Schema.String }))
export const WarehouseIndexMetadataSchema = Schema.Array(
	Schema.Struct({
		table: Schema.String,
		name: Schema.String,
		type: Schema.String,
		expression: Schema.optionalKey(Schema.String),
		expr: Schema.optionalKey(Schema.String),
	}),
)
export const WarehouseColumnMetadataSchema = Schema.Array(
	Schema.Struct({ table: Schema.String, name: Schema.String }),
)
export const WarehouseSettingMetadataSchema = Schema.Array(
	Schema.Struct({ name: Schema.String, value: Schema.Union([Schema.String, Schema.Number]) }),
)

export const baselineWarehouseCapabilities = (): WarehouseCapabilities => ({
	serverVersion: undefined,
	features: new Set(),
	columns: new Set(),
	indexes: new Map(),
	fullTextSearchSetting: "unavailable",
	metadataAvailable: false,
	absentTables: new Set(),
})

const indexKey = (table: string, name: string): string => `${table}.${name}`
const columnKey = (table: string, name: string): string => `${table}.${name}`

const hasIndexType = (
	indexes: ReadonlyMap<string, WarehouseIndexCapability>,
	table: string,
	name: string,
	typePrefix: string,
): boolean => {
	const index = indexes.get(indexKey(table, name))
	return index !== undefined && Str.startsWith(typePrefix)(Str.toLowerCase(index.type))
}

const hasColumn = (columns: ReadonlySet<string>, table: string, name: string): boolean =>
	columns.has(columnKey(table, name))

export const deriveWarehouseCapabilities = (input: {
	readonly serverVersion?: string | undefined
	readonly indexes: ReadonlyArray<WarehouseIndexMetadataRow>
	readonly columns: ReadonlyArray<WarehouseColumnMetadataRow>
	readonly settings?: ReadonlyArray<WarehouseSettingMetadataRow>
	/** Managed gateways may expose settings metadata but reject inline overrides. */
	readonly allowSettingOverrides?: boolean
	/** Tables the columns probe also covered, which a cluster may legitimately lack. */
	readonly optionalTables?: ReadonlyArray<string>
}): WarehouseCapabilities => {
	const indexes = new Map<string, WarehouseIndexCapability>()
	for (const row of input.indexes) {
		indexes.set(indexKey(row.table, row.name), {
			table: row.table,
			name: row.name,
			type: row.type,
			expression: row.expression ?? row.expr ?? "",
		})
	}
	const columns = new Set(Arr.map(input.columns, (row) => columnKey(row.table, row.name)))
	const features = new Set<WarehouseSearchFeature>()
	const fullTextSetting = Arr.findFirst(
		input.settings ?? [],
		(row) => row.name === "enable_full_text_index",
	)
	const fullTextValue = Option.match(fullTextSetting, {
		onNone: () => "0",
		onSome: (row) => row.value ?? "0",
	})
	const fullTextSearchSetting =
		String(fullTextValue) === "1"
			? "enabled"
			: Option.isSome(fullTextSetting) && input.allowSettingOverrides
				? "available"
				: "unavailable"

	if (
		fullTextSearchSetting !== "unavailable" &&
		hasIndexType(indexes, "logs", "idx_lower_body_text", "text")
	) {
		features.add("logs.body.text")
	} else if (hasIndexType(indexes, "logs", "idx_lower_body", "tokenbf_v1")) {
		features.add("logs.body.tokenbf")
	}

	const logsBloomNames = [
		"idx_resource_attr_keys",
		"idx_resource_attr_vals",
		"idx_scope_attr_keys",
		"idx_scope_attr_vals",
		"idx_log_attr_keys",
		"idx_log_attr_vals",
	] as const
	if (Arr.every(logsBloomNames, (name) => hasIndexType(indexes, "logs", name, "bloom_filter"))) {
		features.add("logs.attributes.bloom")
	}

	const tracesBloomNames = [
		"idx_span_attr_keys",
		"idx_span_attr_vals",
		"idx_resource_attr_keys",
		"idx_resource_attr_vals",
	] as const
	if (Arr.every(tracesBloomNames, (name) => hasIndexType(indexes, "traces", name, "bloom_filter"))) {
		features.add("traces.attributes.bloom")
	}

	const logsTextItems = [
		["ResourceAttributeItems", "idx_resource_attr_items_text"],
		["ScopeAttributeItems", "idx_scope_attr_items_text"],
		["LogAttributeItems", "idx_log_attr_items_text"],
	] as const
	if (
		fullTextSearchSetting !== "unavailable" &&
		Arr.every(
			logsTextItems,
			([column, index]) =>
				hasColumn(columns, "logs", column) && hasIndexType(indexes, "logs", index, "text"),
		)
	) {
		features.add("logs.attributes.text")
	}

	const tracesTextItems = [
		["ResourceAttributeItems", "idx_resource_attr_items_text"],
		["ScopeAttributeItems", "idx_scope_attr_items_text"],
		["SpanAttributeItems", "idx_span_attr_items_text"],
	] as const
	if (
		fullTextSearchSetting !== "unavailable" &&
		Arr.every(
			tracesTextItems,
			([column, index]) =>
				hasColumn(columns, "traces", column) && hasIndexType(indexes, "traces", index, "text"),
		)
	) {
		features.add("traces.attributes.text")
	}

	// An empty columns probe (denied or failed) proves nothing; only a probe that
	// saw `traces` is evidence that a missing optional table is really missing.
	const probeSawTraces = Arr.some(input.columns, (row) => row.table === "traces")
	const absentTables = new Set(
		probeSawTraces
			? Arr.filter(
					input.optionalTables ?? [],
					(table) => !Arr.some(input.columns, (row) => row.table === table),
				)
			: [],
	)

	return {
		serverVersion: input.serverVersion,
		features,
		columns,
		indexes,
		fullTextSearchSetting,
		metadataAvailable: true,
		absentTables,
	}
}

/** A warehouse table, named as its datasource names it. */
export interface WarehouseTable {
	readonly name: string
}

/** The BYO-optional rollup tables the capability probe checks for. */
export const OPTIONAL_ROLLUP_TABLES = [
	Datasources.traceFacetsHourly.name,
	Datasources.serviceOverviewMinutely.name,
	Datasources.serviceOperationsMinutely.name,
	Datasources.serviceOperationsHourly.name,
] as const

/** False only when the probe proved the table is absent; unknown stays optimistic. */
export const hasWarehouseTable = (capabilities: WarehouseCapabilities, table: WarehouseTable): boolean =>
	!capabilities.absentTables.has(table.name)

/**
 * The query-time twin of {@link hasWarehouseTable}: true for the missing-table
 * config error whose message names one of `tables`. Any other missing table, or
 * a timeout naming one of them, surfaces: a fallback would read the rest anyway.
 */
export const isMissingWarehouseTable =
	(...tables: ReadonlyArray<WarehouseTable>) =>
	(error: unknown): boolean => {
		if (!Predicate.isTagged(error, "@maple/http/errors/WarehouseConfigError")) return false
		const message = Predicate.hasProperty(error, "message") ? error.message : undefined
		return Predicate.isString(message) && Arr.some(tables, (table) => Str.includes(table.name)(message))
	}

/**
 * True for the schema-drift error whose message names one of `columns`: the table predates them
 * (an unapplied migration). Every other drift surfaces.
 */
export const isMissingWarehouseColumn =
	(...columns: ReadonlyArray<string>) =>
	(error: unknown): boolean => {
		if (!Predicate.isTagged(error, "@maple/http/errors/WarehouseSchemaDriftError")) return false
		const message = Predicate.hasProperty(error, "message") ? error.message : undefined
		return (
			Predicate.isString(message) &&
			Arr.some(columns, (column) => new RegExp(`\\b${column}\\b`).test(message))
		)
	}

/**
 * `traces` predates its flags and dropped counts (migration 0085). The span detail then reads
 * them as unknown, which is what a row written before the columns holds.
 */
export const isMissingSpanFidelityColumns = isMissingWarehouseColumn(
	"Flags",
	"DroppedAttributesCount",
	"DroppedEventsCount",
	"DroppedLinksCount",
)

/**
 * `logs` predates its observed time, event name column and dropped count (migration 0085). The
 * log detail then reads the name from the `event.name` attribute and the rest as unknown.
 */
export const isMissingLogFidelityColumns = isMissingWarehouseColumn(
	"ObservedTimestamp",
	"EventName",
	"DroppedAttributesCount",
)

export const hasWarehouseFeature = (
	capabilities: WarehouseCapabilities,
	feature: WarehouseSearchFeature,
): boolean => capabilities.features.has(feature)

/** Where a log's event name is read: the `EventName` column, or the attribute it is computed from. */
export type LogEventNameSource = "column" | "attribute"

/** The column only where the probe saw it: a cluster below migration 0085 has the attribute alone. */
export const logEventNameSource = (capabilities: WarehouseCapabilities): LogEventNameSource =>
	hasColumn(capabilities.columns, Datasources.logs._name, "EventName") ? "column" : "attribute"

/** Where a raw row's environment is read: the `DeploymentEnv` column, or the attributes it is computed from. */
export type EnvironmentSource = "column" | "attribute"

/** The column only where the probe saw it: a cluster below migration 0088 has the attributes alone. */
export const traceEnvironmentSource = (capabilities: WarehouseCapabilities): EnvironmentSource =>
	hasColumn(capabilities.columns, Datasources.traces._name, "DeploymentEnv") ? "column" : "attribute"

/** As `traceEnvironmentSource`, for `logs` and migration 0089. */
export const logEnvironmentSource = (capabilities: WarehouseCapabilities): EnvironmentSource =>
	hasColumn(capabilities.columns, Datasources.logs._name, "DeploymentEnv") ? "column" : "attribute"

export type AttributeIndexMode = "none" | "bloom" | "text"
export type LogBodySearchMode = "scan" | "tokenbf" | "text"

export const attributeIndexMode = (
	capabilities: WarehouseCapabilities,
	table: "logs" | "traces",
): AttributeIndexMode => {
	if (hasWarehouseFeature(capabilities, `${table}.attributes.text`)) return "text"
	if (hasWarehouseFeature(capabilities, `${table}.attributes.bloom`)) return "bloom"
	return "none"
}

/** How a raw `traces` read filters on this warehouse; spread into a trace query's options. */
export const traceReadModes = (capabilities: WarehouseCapabilities) => ({
	attributeIndexMode: attributeIndexMode(capabilities, "traces"),
	environmentSource: traceEnvironmentSource(capabilities),
})

export const logBodySearchMode = (capabilities: WarehouseCapabilities): LogBodySearchMode => {
	if (hasWarehouseFeature(capabilities, "logs.body.text")) return "text"
	if (hasWarehouseFeature(capabilities, "logs.body.tokenbf")) return "tokenbf"
	return "scan"
}
