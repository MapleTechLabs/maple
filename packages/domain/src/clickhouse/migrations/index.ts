import type { BackfillSpec } from "../backfill"
import type { DropUnkeyedColumnSpec, RepairZeroKeyColumnSpec } from "../unkeyed-column"
import { migration_0001_initial } from "./0001_initial"
import { migration_0002_service_map_edges_rollup } from "./0002_service_map_edges_rollup"
import { migration_0003_error_events_label } from "./0003_error_events_label"
import { migration_0004_service_namespace_projections } from "./0004_service_namespace_projections"
import { migration_0005_alert_checks_error_columns } from "./0005_alert_checks_error_columns"
import { migration_0006_db_edge_namespace } from "./0006_db_edge_namespace"
import { migration_0007_db_namespace_hyperdrive } from "./0007_db_namespace_hyperdrive"
import { migration_0008_service_operations_minutely } from "./0008_service_operations_minutely"
import { migration_0009_one_year_service_history } from "./0009_one_year_service_history"
import { migration_0010_search_indexes } from "./0010_search_indexes"
import { migration_0011_session_analytics_columns } from "./0011_session_analytics_columns"
import { migration_0012_session_event_attribute_keys } from "./0012_session_event_attribute_keys"
import { migration_0013_service_map_ingest_bridge } from "./0013_service_map_ingest_bridge"
import { migration_0014_web_events } from "./0014_web_events"
import { migration_0015_service_overview_minutely } from "./0015_service_overview_minutely"
import { migration_0016_error_events_4xx_and_frame_redaction } from "./0016_error_events_4xx_and_frame_redaction"
import { migration_0017_error_service_version_columns } from "./0017_error_service_version_columns"
import { migration_0018_apple_crash_frames } from "./0018_apple_crash_frames"
import { migration_0019_mv_sweep } from "./0019_mv_sweep"
import { migration_0020_semconv_key_renames } from "./0020_semconv_key_renames"
import { migration_0021_product_events } from "./0021_product_events"
import { migration_0022_service_map_edge_quantiles } from "./0022_service_map_edge_quantiles"
import { migration_0023_service_operations_discriminators } from "./0023_service_operations_discriminators"
import { migration_0024_ai_trace_index } from "./0024_ai_trace_index"
import { migration_0025_commit_sha_vcs_revision } from "./0025_commit_sha_vcs_revision"
import { migration_0026_ai_trace_index_filter_columns } from "./0026_ai_trace_index_filter_columns"
import { migration_0027_audit_log } from "./0027_audit_log"
import { migration_0028_product_events_from_traces } from "./0028_product_events_from_traces"
import { migration_0029_ai_trace_index_usage_conventions } from "./0029_ai_trace_index_usage_conventions"
import { migration_0030_error_events_attribute_fallback } from "./0030_error_events_attribute_fallback"
import { migration_0031_ai_trace_index_list_columns } from "./0031_ai_trace_index_list_columns"
import { migration_0032_ai_trace_index_tool_detail_columns } from "./0032_ai_trace_index_tool_detail_columns"
import { migration_0033_ai_crawler_requests } from "./0033_ai_crawler_requests"
import { migration_0034_trace_facets_hourly } from "./0034_trace_facets_hourly"
import { migration_0035_ai_trace_index_gateway_stamps } from "./0035_ai_trace_index_gateway_stamps"
import { migration_0036_alert_checks_skip_reason } from "./0036_alert_checks_skip_reason"
import { migration_0037_service_overview_spans_span_kind } from "./0037_service_overview_spans_span_kind"
import { migration_0038_external_edges_legacy_db_system } from "./0038_external_edges_legacy_db_system"
import { migration_0039_error_fingerprint_v3 } from "./0039_error_fingerprint_v3"
import { migration_0040_error_fingerprint_span_name_frames } from "./0040_error_fingerprint_span_name_frames"
import { migration_0041_alert_checks_level } from "./0041_alert_checks_level"
import { migration_0042_trace_index } from "./0042_trace_index"
import { migration_0043_traces_span_name_index } from "./0043_traces_span_name_index"
import { migration_0044_drop_trace_detail_spans } from "./0044_drop_trace_detail_spans"
import { migration_0045_ttl_only_drop_parts } from "./0045_ttl_only_drop_parts"
import { migration_0046_source_usage_hourly } from "./0046_source_usage_hourly"
import { migration_0047_ci_runs_jobs } from "./0047_ci_runs_jobs"
import { migration_0048_service_api_http_details } from "./0048_service_api_http_details"
import { migration_0049_service_map_db_edges_minutely } from "./0049_service_map_db_edges_minutely"
import { migration_0050_security_telemetry } from "./0050_security_telemetry"
import { migration_0051_error_fingerprint_fuzz_fixes } from "./0051_error_fingerprint_fuzz_fixes"
import { migration_0052_error_fingerprint_json_frames } from "./0052_error_fingerprint_json_frames"
import { migration_0053_error_fingerprint_interleaved_values } from "./0053_error_fingerprint_interleaved_values"
import { migration_0054_error_custom_fingerprint } from "./0054_error_custom_fingerprint"
import { migration_0055_error_fingerprint_v4 } from "./0055_error_fingerprint_v4"
import { migration_0056_user_activity_hourly } from "./0056_user_activity_hourly"
import { migration_0057_error_events_user_id } from "./0057_error_events_user_id"
import { migration_0058_user_activity_channels } from "./0058_user_activity_channels"
import { migration_0059_service_overview_slo_latency_ladder } from "./0059_service_overview_slo_latency_ladder"
import { migration_0060_search_console_daily } from "./0060_search_console_daily"
import { migration_0061_error_events_blank_event_fingerprint } from "./0061_error_events_blank_event_fingerprint"
import { migration_0062_scanner_autonomous_agents } from "./0062_scanner_autonomous_agents"
import { migration_0063_cost_daily } from "./0063_cost_daily"
import { migration_0064_audit_trail_events } from "./0064_audit_trail_events"
import { migration_0065_user_activity_identity } from "./0065_user_activity_identity"
import { migration_0066_aws_metrics_hourly } from "./0066_aws_metrics_hourly"
import { migration_0067_profiles } from "./0067_profiles"
import { migration_0068_service_usage_profiles } from "./0068_service_usage_profiles"
import { migration_0069_error_fingerprint_v5 } from "./0069_error_fingerprint_v5"
import { migration_0070_user_activity_daily } from "./0070_user_activity_daily"
import { migration_0071_person_properties } from "./0071_person_properties"
import { migration_0072_ai_evaluations } from "./0072_ai_evaluations"
import { migration_0073_error_fingerprint_default_extension } from "./0073_error_fingerprint_default_extension"
import { migration_0074_service_identity } from "./0074_service_identity"
import { migration_0075_retention_days } from "./0075_retention_days"
import { migration_0076_ai_evaluation_boolean_verdicts } from "./0076_ai_evaluation_boolean_verdicts"
import { migration_0077_retention_storage } from "./0077_retention_storage"
import { migration_0078_infra_metrics_hourly } from "./0078_infra_metrics_hourly"
import { migration_0079_user_active_days } from "./0079_user_active_days"
import { migration_0080_infra_rollup_semconv_state } from "./0080_infra_rollup_semconv_state"
import { migration_0081_infra_rollup_k8s_semconv } from "./0081_infra_rollup_k8s_semconv"
import { migration_0082_trace_index_span_count_and_links } from "./0082_trace_index_span_count_and_links"
import { migration_0083_dependency_edge_targets } from "./0083_dependency_edge_targets"
import { migration_0084_metric_catalog_key_rollups } from "./0084_metric_catalog_key_rollups"
import { migration_0085_span_log_fidelity } from "./0085_span_log_fidelity"
import { migration_0086_ai_trace_index_provider_operation } from "./0086_ai_trace_index_provider_operation"
import { migration_0087_error_view_steps } from "./0087_error_view_steps"
import { migration_0088_traces_deployment_env } from "./0088_traces_deployment_env"
import { migration_0089_logs_deployment_env } from "./0089_logs_deployment_env"
import { migration_0090_gcp_metrics_hourly } from "./0090_gcp_metrics_hourly"
import { migration_0091_error_previous_fingerprint } from "./0091_error_previous_fingerprint"
import { migration_0092_error_views_cascade } from "./0092_error_views_cascade"
import { migration_0093_span_calls_hourly } from "./0093_span_calls_hourly"
import { Array as Arr, Number as Num, Option, Predicate, Record as Rec } from "effect"

/**
 * A migration statement is either a raw SQL string (structural DDL), a
 * structured {@link BackfillSpec} the apply engine can split into time-windowed
 * chunks (see `../backfill.ts`), or a {@link DropUnkeyedColumnSpec} or
 * {@link RepairZeroKeyColumnSpec} planned against the cluster.
 */
export type MigrationStatement = string | BackfillSpec | DropUnkeyedColumnSpec | RepairZeroKeyColumnSpec

export interface ClickHouseMigration {
	readonly version: number
	readonly description: string
	readonly statements: ReadonlyArray<MigrationStatement>
	/** Performance-only migrations are applied normally but do not gate direct ingest. */
	readonly requiredForIngest?: boolean
	/**
	 * A failure fails the apply instead of being skipped, though the migration does not gate
	 * ingest: set on one that drops a view it recreates, so a view is never left missing silently.
	 */
	readonly failureIsFatal?: boolean
}

/** Whether an apply may record a failed `migration` as skipped and retry it on the next apply. */
export const migrationFailureIsSkippable = (migration: ClickHouseMigration): boolean =>
	migration.requiredForIngest === false && migration.failureIsFatal !== true

/** Views that replace an older one under a new name: only this migration creates them, as it drops the old. */
export const replacementViews: Rec.ReadonlyRecord<string, number> = {
	error_events_by_time_cascade_mv: 92,
	error_fingerprint_lineage_cascade_mv: 92,
}

/** The view a statement creates, drops or changes the query of. */
const viewSetBy = (statement: MigrationStatement): Option.Option<string> =>
	Predicate.isString(statement)
		? Option.fromNullishOr(
				/^\s*(?:CREATE MATERIALIZED VIEW (?:IF NOT EXISTS )?|DROP VIEW (?:IF EXISTS )?|ALTER TABLE )(\w+)(?: TO | MODIFY QUERY|;?\s*$)/.exec(
					statement,
				)?.[1],
			)
		: Option.none()

/**
 * `migration` without its statements on views a newer applied one has set: a late retry must not
 * put an old query or a replaced view back. One that must succeed or swaps tables runs whole.
 */
export const withoutSupersededViews = (
	migration: ClickHouseMigration,
	applied: ReadonlySet<number>,
): ClickHouseMigration => {
	const swapsTables = Arr.some(
		migration.statements,
		(statement) =>
			Predicate.isString(statement) &&
			/^\s*(?:DROP TABLE|RENAME TABLE|EXCHANGE TABLES)\b/.test(statement),
	)
	if (swapsTables || !migrationFailureIsSkippable(migration)) return migration
	const newer = Arr.filter(migrations, ({ version }) => version > migration.version && applied.has(version))
	const superseded = Arr.flatMap(newer, ({ statements }) => Arr.getSomes(Arr.map(statements, viewSetBy)))
	return {
		...migration,
		statements: Arr.filter(
			migration.statements,
			(statement) => !Option.exists(viewSetBy(statement), (view) => Arr.contains(superseded, view)),
		),
	}
}

/**
 * Ordered list of every ClickHouse schema migration.
 *
 * The first entry is always the snapshot of the current schema (regenerated by
 * `bun run clickhouse:schema`). Subsequent entries are hand-authored deltas —
 * each one's `statements` should be the minimal set of `ALTER TABLE`,
 * `MATERIALIZE COLUMN`, or `CREATE MATERIALIZED VIEW` calls that take a server
 * from version N-1 to version N.
 *
 * A future improvement: a CI check that replays migrations 1..N against a fresh
 * ClickHouse and asserts the resulting `SHOW CREATE TABLE` matches running
 * just the latest snapshot. For now, snapshot tests on the DDL emitter plus
 * the live-DDL CI test catch the most common drift cases.
 */
export const migrations: ReadonlyArray<ClickHouseMigration> = [
	migration_0001_initial,
	migration_0002_service_map_edges_rollup,
	migration_0003_error_events_label,
	migration_0004_service_namespace_projections,
	migration_0005_alert_checks_error_columns,
	migration_0006_db_edge_namespace,
	migration_0007_db_namespace_hyperdrive,
	migration_0008_service_operations_minutely,
	migration_0009_one_year_service_history,
	migration_0010_search_indexes,
	migration_0011_session_analytics_columns,
	migration_0012_session_event_attribute_keys,
	migration_0013_service_map_ingest_bridge,
	migration_0014_web_events,
	migration_0015_service_overview_minutely,
	migration_0016_error_events_4xx_and_frame_redaction,
	migration_0017_error_service_version_columns,
	migration_0018_apple_crash_frames,
	migration_0019_mv_sweep,
	migration_0020_semconv_key_renames,
	migration_0021_product_events,
	migration_0022_service_map_edge_quantiles,
	migration_0023_service_operations_discriminators,
	migration_0024_ai_trace_index,
	migration_0025_commit_sha_vcs_revision,
	migration_0026_ai_trace_index_filter_columns,
	migration_0027_audit_log,
	migration_0028_product_events_from_traces,
	migration_0029_ai_trace_index_usage_conventions,
	migration_0030_error_events_attribute_fallback,
	migration_0031_ai_trace_index_list_columns,
	migration_0032_ai_trace_index_tool_detail_columns,
	migration_0033_ai_crawler_requests,
	migration_0034_trace_facets_hourly,
	migration_0035_ai_trace_index_gateway_stamps,
	migration_0036_alert_checks_skip_reason,
	migration_0037_service_overview_spans_span_kind,
	migration_0038_external_edges_legacy_db_system,
	migration_0039_error_fingerprint_v3,
	migration_0040_error_fingerprint_span_name_frames,
	migration_0041_alert_checks_level,
	migration_0042_trace_index,
	migration_0043_traces_span_name_index,
	migration_0044_drop_trace_detail_spans,
	migration_0045_ttl_only_drop_parts,
	migration_0046_source_usage_hourly,
	migration_0047_ci_runs_jobs,
	migration_0048_service_api_http_details,
	migration_0049_service_map_db_edges_minutely,
	migration_0050_security_telemetry,
	migration_0051_error_fingerprint_fuzz_fixes,
	migration_0052_error_fingerprint_json_frames,
	migration_0053_error_fingerprint_interleaved_values,
	migration_0054_error_custom_fingerprint,
	migration_0055_error_fingerprint_v4,
	migration_0056_user_activity_hourly,
	migration_0057_error_events_user_id,
	migration_0058_user_activity_channels,
	migration_0059_service_overview_slo_latency_ladder,
	migration_0060_search_console_daily,
	migration_0061_error_events_blank_event_fingerprint,
	migration_0062_scanner_autonomous_agents,
	migration_0063_cost_daily,
	migration_0064_audit_trail_events,
	migration_0065_user_activity_identity,
	migration_0066_aws_metrics_hourly,
	migration_0067_profiles,
	migration_0068_service_usage_profiles,
	migration_0069_error_fingerprint_v5,
	migration_0070_user_activity_daily,
	migration_0071_person_properties,
	migration_0072_ai_evaluations,
	migration_0073_error_fingerprint_default_extension,
	migration_0074_service_identity,
	migration_0075_retention_days,
	migration_0076_ai_evaluation_boolean_verdicts,
	migration_0077_retention_storage,
	migration_0078_infra_metrics_hourly,
	migration_0079_user_active_days,
	migration_0080_infra_rollup_semconv_state,
	migration_0081_infra_rollup_k8s_semconv,
	migration_0082_trace_index_span_count_and_links,
	migration_0083_dependency_edge_targets,
	migration_0084_metric_catalog_key_rollups,
	migration_0085_span_log_fidelity,
	migration_0086_ai_trace_index_provider_operation,
	migration_0087_error_view_steps,
	migration_0088_traces_deployment_env,
	migration_0089_logs_deployment_env,
	migration_0090_gcp_metrics_hourly,
	migration_0091_error_previous_fingerprint,
	migration_0092_error_views_cascade,
	migration_0093_span_calls_hourly,
] as const

/** Highest migration `version` bundled — i.e. the schema level a fully-applied
 * ClickHouse instance reaches. */
export const latestMigrationVersion: number = Arr.reduce(migrations, 0, (max, migration) =>
	Num.ReducerMax.combine(max, migration.version),
)

/**
 * The ClickHouse schema identity used to gate BYO-ClickHouse **ingest readiness**
 * (`org_clickhouse_settings.schema_version`): the ingest gateway routes an org's
 * frames to its own ClickHouse only when the stored value equals this.
 *
 * Deliberately the latest ingest-required migration version — NOT the
 * `clickHouseProjectRevision` hash,
 * which is shared with the Tinybird manifest and therefore bumps on Tinybird-only
 * schema changes. Keying on that global hash silently un-readied every BYO-CH org
 * (routing their ingest to managed Tinybird while the dashboard kept reading their
 * ClickHouse → invisible data) whenever an unrelated Tinybird datasource changed.
 * Performance-only migrations set `requiredForIngest: false`; they can improve
 * query speed without interrupting routing to an otherwise compatible schema.
 *
 * Stamped into Postgres by the API's applySchema workflow and the schemaDiff self-heal,
 * and compared by the Rust ingest gateway (emitted as `SCHEMA_VERSION` into
 * `clickhouse_insert_mappings.rs` by `scripts/generate-clickhouse-insert-mappings.ts`).
 */
export const clickHouseSchemaVersion: string = String(
	Arr.reduce(migrations, 0, (max, migration) =>
		migration.requiredForIngest === false ? max : Num.ReducerMax.combine(max, migration.version),
	),
)
