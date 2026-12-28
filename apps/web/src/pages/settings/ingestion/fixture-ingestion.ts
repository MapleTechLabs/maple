/** The Ingestion tab's fixtures: ingest keys, a connection check, two rules, a recommendation and a mapping. */
import {
	V2AttributeMapping,
	V2IngestKeys,
	V2IngestRule,
	V2IngestRuleStats,
	V2IngestRuleSuggestions,
	V2Recommendation,
} from "@maple/domain/http/v2"
import { Schema } from "effect"

export const ingestKeys = () =>
	Schema.decodeSync(V2IngestKeys)({
		object: "ingest_keys",
		public_key: "maple_pk_9f2cB1x8Kt7pQ2wR5vN0sL3d",
		private_key: "maple_sk_4hT8mW2xQ9vB7nK1pL5rS3cZ",
		public_rotated_at: "2026-07-01T12:00:00.000Z",
		private_rotated_at: "2026-11-01T12:00:00.000Z",
	})

export const overviewRows = (spans = 12_400) => [
	{ serviceName: "checkout", spanCount: spans },
	{ serviceName: "payments", spanCount: 3_100 },
]

const rule = (
	id: string,
	name: string,
	position: number,
	enabled: boolean,
	action: unknown,
	conditions: unknown,
) =>
	Schema.decodeUnknownSync(V2IngestRule)({
		id,
		object: "ingest_rule",
		name,
		enabled,
		position,
		signals: ["logs"],
		conditions,
		action,
		created_at: "2026-11-01T12:00:00.000Z",
		updated_at: "2026-11-01T12:00:00.000Z",
	})

export const DROP_DEBUG_ID = "irule_YofPTrK9782DWwcnXhpcCw"

export const ingestRules = () => [
	rule(DROP_DEBUG_ID, "Drop debug logs", 0, true, { type: "drop", keep_percent: 0 }, [
		{ field: "severity", op: "lt", value: "info" },
	]),
	rule(
		"irule_ZofPTrK9782DWwcnXhpcCw",
		"Redact emails",
		1,
		false,
		{
			type: "redact",
			keys: [],
			detectors: ["email"],
			patterns: [],
			scopes: ["attributes", "body"],
			method: "mask",
		},
		[],
	),
]

export const ingestRuleStats = () =>
	Schema.decodeSync(V2IngestRuleStats)({
		object: "ingest_rule_stats",
		start_time: "2026-11-19T12:00:00.000Z",
		end_time: "2026-11-20T12:00:00.000Z",
		rules: [
			{
				id: DROP_DEBUG_ID,
				matched: 1500,
				dropped: 1500,
				dropped_bytes: 340_000_000,
				redacted_values: 0,
				parse_failed: 0,
				signals: [
					{
						signal: "logs",
						matched: 1500,
						dropped: 1500,
						dropped_bytes: 340_000_000,
						redacted_values: 0,
						parse_failed: 0,
					},
				],
			},
		],
		signals: [],
		hourly: [],
	})

export const ingestRuleSuggestions = (count = 1) =>
	Schema.decodeUnknownSync(V2IngestRuleSuggestions)({
		object: "ingest_rule_suggestions",
		start_time: "2026-11-19T12:00:00.000Z",
		end_time: "2026-11-20T12:00:00.000Z",
		data: [
			{
				signal: "logs",
				service_name: "payments",
				level: "debug",
				span_name: null,
				reason: "debug_logs",
				keep_percent: 0,
				records: 2_840_000,
				bytes: 812_000_000,
				saved_bytes: 812_000_000,
				share: 0.24,
			},
		].slice(0, count),
	})

export const RENAME_ID = "rec_YofPTrK9782DWwcnXhpcCw"

export const renameRecommendation = (status: "open" | "dismissed" = "open") =>
	Schema.decodeSync(V2Recommendation)({
		id: RENAME_ID,
		object: "recommendation",
		number: 7,
		recommendation_key: "rename:http.status_code",
		kind: "rename",
		source_key: "http.status_code",
		canonical_key: "http.response.status_code",
		status,
		usage_count: 4182,
		opened_at: "2026-11-01T12:00:00.000Z",
		updated_at: "2026-11-15T09:12:00.000Z",
		resolved_at: status === "open" ? null : "2026-11-16T09:12:00.000Z",
	})

export const MAPPING_ID = "amap_YofPTrK9782DWwcnXhpcCw"

export const attributeMapping = () =>
	Schema.decodeSync(V2AttributeMapping)({
		id: MAPPING_ID,
		object: "attribute_mapping",
		name: "Promote team label",
		source_context: "resource",
		source_key: "labels.team",
		target_key: "team",
		operation: "copy",
		enabled: false,
		created_at: "2026-11-01T12:00:00.000Z",
		updated_at: "2026-11-15T09:12:00.000Z",
	})
