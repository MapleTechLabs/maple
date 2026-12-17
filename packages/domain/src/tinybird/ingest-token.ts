import { Option, Record as Rec } from "effect"
import * as Datasources from "./datasources"

/** The token the ingest gateway and its OTel collector write with. It can only append. */
export const INGEST_APPEND_TOKEN = "maple_ingest_append"

/**
 * The datasources the gateway inserts telemetry into. `scripts/generate-clickhouse-insert-mappings.ts`
 * builds the gateway's insert table (`clickhouse_insert_mappings.rs`) from this list.
 */
export const INGEST_INSERT_DATASOURCES = [
	Datasources.traces._name,
	Datasources.logs._name,
	Datasources.metricsSum._name,
	Datasources.metricsGauge._name,
	Datasources.metricsHistogram._name,
	Datasources.metricsExponentialHistogram._name,
	Datasources.profiles._name,
	Datasources.sessionReplays._name,
	Datasources.sessionReplayEvents._name,
	Datasources.sessionEvents._name,
	Datasources.productEvents._name,
] as const

/**
 * Columns the gateway writes to Tinybird but leaves out of its self-managed ClickHouse insert,
 * so the table default fills them there: a cluster below migration 75 has no `RetentionDays`,
 * one below 76 no `EventsRetentionDays`.
 */
export const SELF_MANAGED_INSERT_OMITTED_COLUMNS: ReadonlySet<string> = new Set([
	"RetentionDays",
	"EventsRetentionDays",
])

/**
 * Columns of migration 0085 the gateway writes to Tinybird but leaves out of its self-managed
 * insert: that insert names its columns, so naming one a cluster below 85 lacks fails the batch.
 * They read NULL there. Maple Local writes them: its store is migrated before it ingests.
 */
export const GATEWAY_SELF_MANAGED_OMITTED_COLUMNS = {
	[Datasources.traces._name]: new Set([
		"Flags",
		"DroppedAttributesCount",
		"DroppedEventsCount",
		"DroppedLinksCount",
	]),
	[Datasources.logs._name]: new Set(["ObservedTimestamp", "DroppedAttributesCount"]),
} satisfies Readonly<Record<string, ReadonlySet<string>>>

const NO_COLUMNS: ReadonlySet<string> = new Set()

/** The columns of `datasource` in {@link GATEWAY_SELF_MANAGED_OMITTED_COLUMNS}; none for the rest. */
export const gatewaySelfManagedOmittedColumns = (datasource: string): ReadonlySet<string> =>
	Option.getOrElse(
		Rec.get<string, ReadonlySet<string>>(GATEWAY_SELF_MANAGED_OMITTED_COLUMNS, datasource),
		() => NO_COLUMNS,
	)

/**
 * Every datasource the append token covers: the insert list plus the audit trail, which the
 * gateway writes outside it. Emitted into Rust as `APPEND_TOKEN_DATASOURCES`, where a test holds
 * the gateway's own datasource constants to it.
 */
export const INGEST_WRITTEN_DATASOURCES: ReadonlySet<string> = new Set([
	...INGEST_INSERT_DATASOURCES,
	Datasources.auditTrailEvents._name,
])

/**
 * A datasource file as `tb deploy` gets it: the gateway's datasources grant the append token,
 * which the deploy creates on first sight. Kept out of the schema manifest and its revision.
 */
export const withIngestAppendToken = (name: string, content: string): string =>
	INGEST_WRITTEN_DATASOURCES.has(name) ? `${content}\n\nTOKEN ${INGEST_APPEND_TOKEN} APPEND\n` : content
