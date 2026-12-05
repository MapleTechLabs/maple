import type { BackfillSpec } from "../backfill"

// Migration 0079: `user_active_days`, the UTC days each end user was active on as one bitmask per
// month, for the Users page's Analytics tab. Backfilled from `user_activity_daily` and
// `product_events` in day chunks before its views exist (the 0048 order). A day written by two chunks
// is the same bit, so a month split across chunks merges whole. `Bucket` is a hash of the user id, in
// the key so a read can seek a fixed share of an org's users. Frozen v79 DDL: never re-derive it from
// a later snapshot.
const USER_ACTIVE_DAYS_COLUMNS = [
	"OrgId",
	"Origin",
	"ServiceNamespace",
	"ServiceName",
	"Month",
	"Bucket",
	"UserId",
	"Days",
]

/** Positional: a chunked backfill sets `prefer_column_name_to_alias`, see 0048. */
const USER_ACTIVE_DAYS_GROUP_BY = "1, 2, 3, 4, 5, 6, 7"

const TELEMETRY_SELECT =
	"\n          OrgId,\n          'telemetry' AS Origin,\n          ServiceNamespace,\n          ServiceName,\n          toDateTime(toStartOfMonth(toDate(Day, 'UTC')), 'UTC') AS Month,\n          toUInt16(cityHash64(UserId) % 1024) AS Bucket,\n          UserId,\n          groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Day, 'UTC')) - 1)) AS Days"

const EVENTS_SELECT =
	"\n          OrgId,\n          'events' AS Origin,\n          '' AS ServiceNamespace,\n          ServiceName,\n          toDateTime(toStartOfMonth(toDate(Timestamp, 'UTC')), 'UTC') AS Month,\n          toUInt16(cityHash64(UserId) % 1024) AS Bucket,\n          UserId,\n          groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Timestamp, 'UTC')) - 1)) AS Days"

const telemetryBackfill: BackfillSpec = {
	kind: "backfill",
	target: "user_active_days",
	columns: USER_ACTIVE_DAYS_COLUMNS,
	from: "user_activity_daily",
	tsColumn: "Day",
	select: TELEMETRY_SELECT,
	where: "UserId != ''",
	groupBy: USER_ACTIVE_DAYS_GROUP_BY,
}

const eventsBackfill: BackfillSpec = {
	kind: "backfill",
	target: "user_active_days",
	columns: USER_ACTIVE_DAYS_COLUMNS,
	from: "product_events",
	tsColumn: "Timestamp",
	select: EVENTS_SELECT,
	where: "UserId != ''",
	groupBy: USER_ACTIVE_DAYS_GROUP_BY,
}

export const migration_0079_user_active_days = {
	version: 79,
	description:
		"Create user_active_days and its views from user_activity_daily and product_events: each user's active days per month for the Users page's analytics",
	requiredForIngest: false,
	statements: [
		"DROP VIEW IF EXISTS user_active_days_telemetry_mv",
		"DROP VIEW IF EXISTS user_active_days_events_mv",
		"CREATE TABLE IF NOT EXISTS user_active_days (\n    OrgId LowCardinality(String),\n    Origin LowCardinality(String),\n    ServiceNamespace LowCardinality(String),\n    ServiceName LowCardinality(String),\n    Month DateTime,\n    Bucket UInt16,\n    UserId String,\n    Days SimpleAggregateFunction(groupBitOr, UInt32)\n)\nENGINE = AggregatingMergeTree\nPARTITION BY toYYYYMM(Month)\nORDER BY (OrgId, Month, Origin, ServiceNamespace, ServiceName, Bucket, UserId)\nTTL toDate(Month) + INTERVAL 400 DAY",
		"ALTER TABLE user_active_days MODIFY SETTING ttl_only_drop_parts = 1",
		"TRUNCATE TABLE IF EXISTS user_active_days",
		telemetryBackfill,
		eventsBackfill,
		`CREATE MATERIALIZED VIEW IF NOT EXISTS user_active_days_telemetry_mv TO user_active_days AS\nSELECT${TELEMETRY_SELECT}\n        FROM user_activity_daily\n        WHERE UserId != ''\n        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId`,
		`CREATE MATERIALIZED VIEW IF NOT EXISTS user_active_days_events_mv TO user_active_days AS\nSELECT${EVENTS_SELECT}\n        FROM product_events\n        WHERE UserId != ''\n        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId`,
	],
} as const
