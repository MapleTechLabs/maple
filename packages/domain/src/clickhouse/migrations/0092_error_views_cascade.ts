/**
 * Migration 0092: the lineage and time-ordered error views read `error_events`, not `traces`, so the
 * fingerprint is planned once per trace insert. Each new view exists before its old one drops: an
 * insert between the two is stored twice, never lost. Frozen v92 DDL: never re-derive it.
 */
export const migration_0092_error_views_cascade = {
	version: 92,
	description: "Derive the error fingerprint once per trace insert and cascade the other error views",
	requiredForIngest: false,
	failureIsFatal: true,
	statements: [
		"CREATE MATERIALIZED VIEW IF NOT EXISTS error_fingerprint_lineage_cascade_mv TO error_fingerprint_lineage AS\nSELECT\n          OrgId,\n          toStartOfMinute(Timestamp) AS Minute,\n          FingerprintHash,\n          PreviousFingerprintHash\n        FROM error_events\n        WHERE PreviousFingerprintHash != 0 AND PreviousFingerprintHash != FingerprintHash",
		"DROP VIEW IF EXISTS error_fingerprint_lineage_mv",
		"CREATE MATERIALIZED VIEW IF NOT EXISTS error_events_by_time_cascade_mv TO error_events_by_time AS\nSELECT\n          OrgId,\n          Timestamp,\n          TraceId,\n          SpanId,\n          ParentSpanId,\n          ServiceName,\n          DeploymentEnv,\n          ExceptionType,\n          ExceptionMessage,\n          ExceptionStacktrace,\n          TopFrame,\n          FingerprintHash,\n          StatusMessage,\n          Duration,\n          ErrorLabel,\n          ServiceVersion,\n          UserId\n        FROM error_events",
		"DROP VIEW IF EXISTS error_events_by_time_mv",
	],
} as const
