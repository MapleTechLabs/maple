import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEventId,
	AlertDestinationId,
	AlertFlowId,
	AlertFlowRunId,
	AlertIncidentEventId,
	AlertIncidentId,
	AlertMaintenanceWindowId,
	AlertRuleId,
	AnomalyIncidentId,
	AlertSilenceId,
	ErrorIssueId,
	OrgId,
	UserId,
} from "@maple/primitives"
import { StoredAlertMaintenanceSchedule } from "@maple/domain/alert-maintenance-windows"
import { AlertIncidentLabels } from "@maple/domain/alerts"
import { AnomalySignalType } from "@maple/domain/anomalies"
import { AuditDetectionFilters } from "@maple/domain/audit-trail"
import { StoredCostBudget } from "@maple/domain/cost-budget"
import { Schema } from "effect"

const StringArray = Schema.Array(Schema.String)
const TickHistory = Schema.Array(Schema.Number)

export const AlertDestinations = PG.table("alert_destinations", {
	columns: {
		id: PG.brand(PG.text, AlertDestinationId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		name: PG.text,
		type: PG.text,
		enabled: PG.column(PG.bool, { default: true }),
		configJson: PG.column(PG.jsonb(), { name: "config_json" }),
		secretCiphertext: PG.column(PG.text, { name: "secret_ciphertext" }),
		secretIv: PG.column(PG.text, { name: "secret_iv" }),
		secretTag: PG.column(PG.text, { name: "secret_tag" }),
		lastTestedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_tested_at" }),
		lastTestError: PG.column(PG.nullable(PG.text), { name: "last_test_error" }),
		/**
		 * Consecutive *terminal* delivery failures (`retry: "never"`: a provider
		 * 4xx, revoked credentials, a deleted channel). Reset to 0 by any
		 * successful delivery and by an edit that could have fixed the config.
		 * A retryable failure (5xx/429/timeout) does not touch it: those are the
		 * provider having a bad minute, not the destination being broken.
		 */
		consecutiveFailures: PG.column(PG.int4, { name: "consecutive_failures", default: 0 }),
		lastFailureAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_failure_at" }),
		/** Set when the counter crossed the auto-disable threshold. */
		disabledAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "disabled_at" }),
		disabledReason: PG.column(PG.nullable(PG.text), { name: "disabled_reason" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		createdBy: PG.column(PG.text, { name: "created_by" }),
		updatedBy: PG.column(PG.text, { name: "updated_by" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_destinations_org_idx", ["orgId"]),
		PG.index("alert_destinations_org_enabled_idx", ["orgId", "enabled"]),
		PG.uniqueIndex("alert_destinations_org_name_idx", ["orgId", "name"]),
	],
	tenantColumn: "orgId",
})

export const AlertRules = PG.table("alert_rules", {
	columns: {
		id: PG.brand(PG.text, AlertRuleId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		name: PG.text,
		notes: PG.nullable(PG.text),
		notificationTemplateJson: PG.column(PG.nullable(PG.jsonb()), { name: "notification_template_json" }),
		enabled: PG.column(PG.bool, { default: true }),
		severity: PG.text,
		serviceNamesJson: PG.column(PG.nullable(PG.jsonb(StringArray)), { name: "service_names_json" }),
		excludeServiceNamesJson: PG.column(PG.nullable(PG.jsonb(StringArray)), {
			name: "exclude_service_names_json",
		}),
		/**
		 * Deployment environments the rule is scoped to. Null/empty means every
		 * environment. Applies to the built-in trace signals;
		 * `builder_query` / `raw_query` carry their own
		 * filters, so it is always empty for those.
		 */
		environmentsJson: PG.column(PG.nullable(PG.jsonb(StringArray)), { name: "environments_json" }),
		/** Anomaly rules only: detector signals in scope. Null/empty means every signal. */
		anomalySignalsJson: PG.column(PG.nullable(PG.jsonb(Schema.Array(AnomalySignalType))), {
			name: "anomaly_signals_json",
		}),
		/** Audit detections only: which events the rule counts. Null/empty means every event. */
		auditFiltersJson: PG.column(PG.nullable(PG.jsonb(AuditDetectionFilters)), {
			name: "audit_filters_json",
		}),
		/** Audit detections only: events that arrived before this do not count. Moves when what is counted changes. */
		auditCountFrom: PG.column(PG.nullable(PG.timestamptzMillis), { name: "audit_count_from" }),
		/** Cost budgets only: the amount, period and slice of spend the rule measures. */
		costBudgetJson: PG.column(PG.nullable(PG.jsonb(StoredCostBudget)), { name: "cost_budget_json" }),
		/** JSON-encoded `string[]` of free-form tags used to group and filter rules. */
		tagsJson: PG.column(PG.nullable(PG.jsonb(StringArray)), { name: "tags_json" }),
		signalType: PG.column(PG.text, { name: "signal_type" }),
		comparator: PG.text,
		threshold: PG.float8,
		thresholdUpper: PG.column(PG.nullable(PG.float8), { name: "threshold_upper" }),
		/** Canonical tiers. The scalar fields project them for single-threshold API clients. */
		thresholdsJson: PG.column(PG.jsonb(), { name: "thresholds_json" }),
		windowMinutes: PG.column(PG.int4, { name: "window_minutes" }),
		/** Minutes between checks, as picked by the author. Null derives it from the window. */
		evaluationIntervalMinutes: PG.column(PG.nullable(PG.int4), { name: "evaluation_interval_minutes" }),
		/**
		 * Set by the scheduler after repeated query timeouts: the rule is checked at least this
		 * far apart, which buys it a longer query limit. Cleared by any edit to the rule.
		 */
		slowedIntervalMinutes: PG.column(PG.nullable(PG.int4), { name: "slowed_interval_minutes" }),
		slowedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "slowed_at" }),
		minimumSampleCount: PG.column(PG.int4, { name: "minimum_sample_count", default: 0 }),
		consecutiveBreachesRequired: PG.column(PG.int4, {
			name: "consecutive_breaches_required",
			default: 2,
		}),
		/** M in "N of the last M checks"; null is N in a row. */
		breachesOutOf: PG.column(PG.nullable(PG.int4), { name: "breaches_out_of" }),
		consecutiveHealthyRequired: PG.column(PG.int4, { name: "consecutive_healthy_required", default: 2 }),
		renotifyIntervalMinutes: PG.column(PG.int4, { name: "renotify_interval_minutes", default: 30 }),
		apdexThresholdMs: PG.column(PG.nullable(PG.float8), { name: "apdex_threshold_ms" }),
		queryBuilderDraftJson: PG.column(PG.nullable(PG.jsonb()), { name: "query_builder_draft_json" }),
		rawQuerySql: PG.column(PG.nullable(PG.text), { name: "raw_query_sql" }),
		groupBy: PG.column(PG.nullable(PG.text), { name: "group_by" }),
		destinationIdsJson: PG.column(PG.jsonb(StringArray), { name: "destination_ids_json" }),
		querySpecJson: PG.column(PG.nullable(PG.jsonb()), { name: "query_spec_json" }),
		reducer: PG.text,
		sampleCountStrategy: PG.column(PG.nullable(PG.text), { name: "sample_count_strategy" }),
		noDataBehavior: PG.column(PG.text, { name: "no_data_behavior" }),
		lastScheduledAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_scheduled_at" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		createdBy: PG.column(PG.text, { name: "created_by" }),
		updatedBy: PG.column(PG.text, { name: "updated_by" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_rules_org_idx", ["orgId"]),
		PG.index("alert_rules_org_enabled_idx", ["orgId", "enabled"]),
		PG.uniqueIndex("alert_rules_org_name_idx", ["orgId", "name"]),
	],
	tenantColumn: "orgId",
})

/**
 * Scheduler claim lock: deliberately NOT a member of `electric_publication_default`.
 *
 * The alerting cron CAS-claims every enabled rule once a minute. That claim used to
 * be an `UPDATE alert_rules SET last_scheduled_at`, which is the worst possible table
 * to touch that often: `alert_rules` is the widest control-plane table (eight jsonb
 * columns plus `raw_query_sql`), it is Electric-synced, and it carried
 * `REPLICA IDENTITY FULL`, so each claim wrote the entire old row *and* the new row
 * into the WAL, shipped both out of PlanetScale to Electric Cloud, and fanned the row
 * out to every connected browser as a shape delta.
 *
 * Holding the lock in its own narrow, unpublished table keeps the per-minute write out
 * of the replication stream entirely. Electric runs with
 * ELECTRIC_MANUAL_TABLE_PUBLISHING=true (see drizzle/20260704212005_electric_publication), so a new
 * table is unpublished unless a migration explicitly adds it; do not add this one.
 */
export const AlertRuleClaims = PG.table("alert_rule_claims", {
	columns: {
		ruleId: PG.column(PG.brand(PG.text, AlertRuleId), { name: "rule_id" }),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		lastScheduledAt: PG.column(PG.timestamptzMillis, { name: "last_scheduled_at" }),
		/** Checks in a row that hit the query time or memory limit; reset by a clean check or an edit. */
		consecutiveLimitFailures: PG.column(PG.int4, { name: "consecutive_limit_failures", default: 0 }),
	},
	primaryKey: ["ruleId"],
	indexes: [PG.index("alert_rule_claims_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export const AlertRuleStates = PG.table("alert_rule_states", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		ruleId: PG.column(PG.brand(PG.text, AlertRuleId), { name: "rule_id" }),
		groupKey: PG.column(PG.text, { name: "group_key", default: "__total__" }),
		consecutiveBreaches: PG.column(PG.int4, { name: "consecutive_breaches", default: 0 }),
		consecutiveHealthy: PG.column(PG.int4, { name: "consecutive_healthy", default: 0 }),
		/**
		 * Recent non-skipped ticks, oldest first, one tier-status code each
		 * (`encodeTick`). A new group has no checks yet.
		 */
		historyJson: PG.column(PG.jsonb(TickHistory), { name: "history_json", default: [] }),
		lastStatus: PG.column(PG.nullable(PG.text), { name: "last_status" }),
		lastValue: PG.column(PG.nullable(PG.float8), { name: "last_value" }),
		lastSampleCount: PG.column(PG.nullable(PG.int4), { name: "last_sample_count" }),
		lastEvaluatedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_evaluated_at" }),
		/**
		 * When a check last read data for the group. An empty window leaves it alone, so it
		 * dates the group's silence. Null on a row no check with data has written since the column.
		 */
		lastReportedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_reported_at" }),
		lastError: PG.column(PG.nullable(PG.text), { name: "last_error" }),
		/** `AlertEvaluationErrorKind` of `lastError`. */
		lastErrorKind: PG.column(PG.nullable(PG.text), { name: "last_error_kind" }),
		/**
		 * Rules an alert flow routes open no incident; this is when the group's current breach
		 * episode began (null when it is not breaching), the incident the hysteresis plans against.
		 */
		signalSince: PG.column(PG.nullable(PG.timestamptzMillis), { name: "signal_since" }),
		signalSeverity: PG.column(PG.nullable(PG.text), { name: "signal_severity" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
	},
	primaryKey: {
		columns: ["orgId", "ruleId", "groupKey"],
		name: "alert_rule_states_org_id_rule_id_group_key_pk",
	},
	indexes: [PG.index("alert_rule_states_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

const alertIncidentsColumns = {
	id: PG.brand(PG.text, AlertIncidentId),
	orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
	ruleId: PG.column(PG.brand(PG.text, AlertRuleId), { name: "rule_id" }),
	incidentKey: PG.column(PG.text, { name: "incident_key" }),
	ruleName: PG.column(PG.text, { name: "rule_name" }),
	groupKey: PG.column(PG.nullable(PG.text), { name: "group_key" }),
	signalType: PG.column(PG.text, { name: "signal_type" }),
	/** Current severity; a tiered rule moves it on escalation and de-escalation. */
	severity: PG.text,
	/** Highest severity reached; null on incidents opened before tiers. */
	peakSeverity: PG.column(PG.nullable(PG.text), { name: "peak_severity" }),
	status: PG.text,
	comparator: PG.text,
	threshold: PG.float8,
	thresholdUpper: PG.column(PG.nullable(PG.float8), { name: "threshold_upper" }),
	firstTriggeredAt: PG.column(PG.timestamptzMillis, { name: "first_triggered_at" }),
	lastTriggeredAt: PG.column(PG.timestamptzMillis, { name: "last_triggered_at" }),
	resolvedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "resolved_at" }),
	lastObservedValue: PG.column(PG.nullable(PG.float8), { name: "last_observed_value" }),
	lastSampleCount: PG.column(PG.nullable(PG.int4), { name: "last_sample_count" }),
	lastEvaluatedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_evaluated_at" }),
	dedupeKey: PG.column(PG.text, { name: "dedupe_key" }),
	lastDeliveredEventType: PG.column(PG.nullable(PG.text), { name: "last_delivered_event_type" }),
	lastNotifiedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "last_notified_at" }),
	// Set while an open incident is waiting on telemetry: the breach stopped
	// showing up but the liveness probe could not prove the data was still
	// flowing. Both are null once the incident is firing or resolved.
	holdReason: PG.column(PG.nullable(PG.text), { name: "hold_reason" }),
	heldSince: PG.column(PG.nullable(PG.timestamptzMillis), { name: "held_since" }),
	// Set while an open incident is acknowledged ("someone is on it"): the
	// scheduler sends no reminders until it is unacknowledged, escalates to a
	// higher severity, or resolves. All four are null otherwise.
	acknowledgedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "acknowledged_at" }),
	acknowledgedByUserId: PG.column(PG.nullable(PG.brand(PG.text, UserId)), {
		name: "acknowledged_by_user_id",
	}),
	acknowledgedByName: PG.column(PG.nullable(PG.text), { name: "acknowledged_by_name" }),
	acknowledgedVia: PG.column(PG.nullable(PG.text), { name: "acknowledged_via" }),
	/** When the incident was first acknowledged; kept through an unacknowledge, an escalation and its resolve. */
	firstAcknowledgedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "first_acknowledged_at" }),
	/**
	 * Set when a person resolved the incident while it still breached: its rule and group open
	 * nothing until one clean healthy check, which clears this.
	 */
	quietSince: PG.column(PG.nullable(PG.timestamptzMillis), { name: "quiet_since" }),
	// Issue-hub link: the error_issues row (kind="alert") this incident
	// feeds, mirroring anomalyIncidents.errorIssueId.
	errorIssueId: PG.column(PG.nullable(PG.brand(PG.text, ErrorIssueId)), { name: "error_issue_id" }),
	// Anomaly rules only: the anomaly incident this alert incident pages on.
	anomalyIncidentId: PG.column(PG.nullable(PG.brand(PG.text, AnomalyIncidentId)), {
		name: "anomaly_incident_id",
	}),
	// What people see as the group when the key is not readable, e.g. an anomaly's
	// "checkout (production)". Null for rules whose group key is its own label.
	groupLabel: PG.column(PG.nullable(PG.text), { name: "group_label" }),
	// The service and environment the incident is about, when the group key does not say.
	labelsJson: PG.column(PG.nullable(PG.jsonb(AlertIncidentLabels)), { name: "labels_json" }),
	/** The silence that last held back one of this incident's notifications. */
	silenceId: PG.column(PG.nullable(PG.brand(PG.text, AlertSilenceId)), { name: "silence_id" }),
	/**
	 * Set when a silence held back a notification the incident still owes. The first
	 * check after every matching silence ends sends it, then clears this.
	 */
	silencedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "silenced_at" }),
	/** Set when an alert flow opened the incident; `ruleId` is then the signal that started the run. */
	flowId: PG.column(PG.nullable(PG.brand(PG.text, AlertFlowId)), { name: "flow_id" }),
	flowRunId: PG.column(PG.nullable(PG.brand(PG.text, AlertFlowRunId)), { name: "flow_run_id" }),
	createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
}
type AlertIncidentsColumns = PG.ColumnsOf<typeof alertIncidentsColumns>

export const AlertIncidents = PG.table("alert_incidents", {
	columns: alertIncidentsColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_incidents_org_idx", ["orgId"]),
		PG.index("alert_incidents_org_status_idx", ["orgId", "status"]),
		PG.index("alert_incidents_org_rule_idx", ["orgId", "ruleId"]),
		PG.index("alert_incidents_org_issue_idx", ["orgId", "errorIssueId"]),
		PG.uniqueIndex("alert_incidents_incident_key_idx", ["incidentKey"]),
		// The scheduler reads the few groups a person resolved by hand at each tick's head.
		PG.index<AlertIncidentsColumns>("alert_incidents_quiet_idx", ["orgId", "ruleId"], {
			where: ($) => $.quietSince.isNotNull(),
		}),
		// One open incident per (rule, group): the scheduler's claim serializes
		// rule evaluation in the common case, and this makes duplicate opens from
		// an expired claim impossible instead of merely unlikely. NULL groupKey
		// rows (pre-scheduler history) escape the constraint; the scheduler always
		// writes a string key.
		// Flow incidents are keyed by their run instead: several flows can read one rule.
		PG.uniqueIndex<AlertIncidentsColumns>(
			"alert_incidents_rule_open_group_idx",
			["orgId", "ruleId", "groupKey"],
			{
				where: `"status" = 'open' and "flow_id" is null`,
			},
		),
		PG.uniqueIndex<AlertIncidentsColumns>("alert_incidents_flow_run_idx", ["flowRunId"], {
			where: ($) => $.flowRunId.isNotNull(),
		}),
		PG.index("alert_incidents_org_flow_first_triggered_idx", ["orgId", "flowId", "firstTriggeredAt"]),
	],
	tenantColumn: "orgId",
})

/**
 * Append-only activity on an alert incident: acknowledgements, unacknowledgements and
 * the scheduler clearing an ack on escalation. The incident row holds the current ack;
 * this holds its history, and is what on-call escalation reads to stop escalating.
 */
export const AlertIncidentEvents = PG.table("alert_incident_events", {
	columns: {
		id: PG.brand(PG.text, AlertIncidentEventId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		incidentId: PG.column(PG.brand(PG.text, AlertIncidentId), { name: "incident_id" }),
		type: PG.text,
		actorUserId: PG.column(PG.nullable(PG.brand(PG.text, UserId)), { name: "actor_user_id" }),
		actorName: PG.column(PG.nullable(PG.text), { name: "actor_name" }),
		/** Null for scheduler-written events. */
		source: PG.nullable(PG.text),
		/** What the event is about when its type alone does not say, e.g. the schedules of an `on_call_gap`. */
		detail: PG.nullable(PG.text),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	},
	primaryKey: ["id"],
	indexes: [PG.index("alert_incident_events_incident_idx", ["orgId", "incidentId", "createdAt"])],
	foreignKeys: [
		PG.foreignKey({
			columns: ["incidentId"],
			references: AlertIncidents,
			foreignColumns: ["id"],
			onDelete: "cascade",
		}),
	],
	tenantColumn: "orgId",
})

export const AlertDeliveryEvents = PG.table("alert_delivery_events", {
	columns: {
		id: PG.brand(PG.text, AlertDeliveryEventId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		incidentId: PG.column(PG.nullable(PG.brand(PG.text, AlertIncidentId)), { name: "incident_id" }),
		ruleId: PG.column(PG.brand(PG.text, AlertRuleId), { name: "rule_id" }),
		destinationId: PG.column(PG.brand(PG.text, AlertDestinationId), { name: "destination_id" }),
		deliveryKey: PG.column(PG.text, { name: "delivery_key" }),
		eventType: PG.column(PG.text, { name: "event_type" }),
		attemptNumber: PG.column(PG.int4, { name: "attempt_number" }),
		status: PG.text,
		scheduledAt: PG.column(PG.timestamptzMillis, { name: "scheduled_at" }),
		claimedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "claimed_at" }),
		claimExpiresAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "claim_expires_at" }),
		claimedBy: PG.column(PG.nullable(PG.text), { name: "claimed_by" }),
		attemptedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "attempted_at" }),
		providerMessage: PG.column(PG.nullable(PG.text), { name: "provider_message" }),
		providerReference: PG.column(PG.nullable(PG.text), { name: "provider_reference" }),
		responseCode: PG.column(PG.nullable(PG.int4), { name: "response_code" }),
		errorMessage: PG.column(PG.nullable(PG.text), { name: "error_message" }),
		/** Set on `status = 'silenced'` rows: the silence that held this delivery back. */
		silenceId: PG.column(PG.nullable(PG.brand(PG.text, AlertSilenceId)), { name: "silence_id" }),
		payloadJson: PG.column(PG.jsonb(), { name: "payload_json" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_delivery_events_org_idx", ["orgId"]),
		PG.index("alert_delivery_events_org_incident_idx", ["orgId", "incidentId"]),
		PG.index("alert_delivery_events_due_idx", ["status", "scheduledAt"]),
		PG.index("alert_delivery_events_claim_idx", ["status", "claimExpiresAt", "scheduledAt"]),
		PG.uniqueIndex("alert_delivery_events_delivery_attempt_idx", ["deliveryKey", "attemptNumber"]),
	],
	tenantColumn: "orgId",
})

/**
 * Notifications a provider accepted, written right after the send and apart from the delivery's
 * own success write, so a worker that reclaims a stalled delivery does not send it again. Keyed
 * like the delivery's idempotency key; rows are pruned after a week.
 */
export const AlertDeliverySends = PG.table("alert_delivery_sends", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		destinationId: PG.column(PG.brand(PG.text, AlertDestinationId), { name: "destination_id" }),
		deliveryKey: PG.column(PG.text, { name: "delivery_key" }),
		/** The sending claim's time, which the delivery records as `attemptedAt` when reclaimed. */
		attemptedAt: PG.column(PG.timestamptzMillis, { name: "attempted_at" }),
		sentAt: PG.column(PG.timestamptzMillis, { name: "sent_at" }),
		providerMessage: PG.column(PG.text, { name: "provider_message" }),
		providerReference: PG.column(PG.nullable(PG.text), { name: "provider_reference" }),
		responseCode: PG.column(PG.nullable(PG.int4), { name: "response_code" }),
		/** False for a ticket filed after its incident resolved: it was filed resolved, so no all-clear. */
		resolveIfLate: PG.column(PG.bool, { name: "resolve_if_late" }),
	},
	primaryKey: {
		columns: ["orgId", "destinationId", "deliveryKey"],
		name: "alert_delivery_sends_pk",
	},
	indexes: [
		PG.index("alert_delivery_sends_sent_idx", ["sentAt"]),
		// The destination cascade matches on this column alone.
		PG.index("alert_delivery_sends_destination_idx", ["destinationId"]),
	],
	// A send that returns after its destination (or org) was deleted writes nothing.
	foreignKeys: [
		PG.foreignKey({
			columns: ["destinationId"],
			references: AlertDestinations,
			foreignColumns: ["id"],
			onDelete: "cascade",
		}),
	],
	tenantColumn: "orgId",
})

const StoredSilenceMatchers = Schema.Struct({
	ruleIds: Schema.optionalKey(Schema.Array(Schema.String)),
	tags: Schema.optionalKey(Schema.Array(Schema.String)),
	services: Schema.optionalKey(Schema.Array(Schema.String)),
	environments: Schema.optionalKey(Schema.Array(Schema.String)),
})

/**
 * A window during which matching rules still evaluate and open incidents, but send
 * no notifications. Ending one early moves `endsAt` to now; a started silence is
 * never deleted, so incident and check history can still name it.
 */
const alertSilencesColumns = {
	id: PG.brand(PG.text, AlertSilenceId),
	orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
	reason: PG.text,
	matchersJson: PG.column(PG.jsonb(StoredSilenceMatchers), { name: "matchers_json" }),
	startsAt: PG.column(PG.timestamptzMillis, { name: "starts_at" }),
	endsAt: PG.column(PG.timestamptzMillis, { name: "ends_at" }),
	/** The maintenance window this silence is one occurrence of; no foreign key, so history outlives the window. */
	maintenanceWindowId: PG.column(PG.nullable(PG.brand(PG.text, AlertMaintenanceWindowId)), {
		name: "maintenance_window_id",
	}),
	/** A window occurrence's baseline opt-out, fixed when written so editing the window keeps history. */
	excludeFromBaselines: PG.column(PG.bool, { name: "exclude_from_baselines", default: false }),
	createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
	createdBy: PG.column(PG.text, { name: "created_by" }),
	updatedBy: PG.column(PG.text, { name: "updated_by" }),
}

type AlertSilencesColumns = PG.ColumnsOf<typeof alertSilencesColumns>

export const AlertSilences = PG.table("alert_silences", {
	columns: alertSilencesColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_silences_org_ends_idx", ["orgId", "endsAt"]),
		// One silence per maintenance occurrence, so materializing it again is an upsert.
		PG.uniqueIndex<AlertSilencesColumns>(
			"alert_silences_maintenance_occurrence_idx",
			["maintenanceWindowId", "startsAt"],
			{ where: ($) => $.maintenanceWindowId.isNotNull() },
		),
	],
	tenantColumn: "orgId",
})

/**
 * A recurring or one-off maintenance window. Its occurrences are written ahead as
 * `alert_silences` rows, and an occurrence can drop its hours from anomaly baselines.
 */
export const AlertMaintenanceWindows = PG.table("alert_maintenance_windows", {
	columns: {
		id: PG.brand(PG.text, AlertMaintenanceWindowId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		name: PG.text,
		reason: PG.nullable(PG.text),
		matchersJson: PG.column(PG.jsonb(StoredSilenceMatchers), { name: "matchers_json" }),
		scheduleJson: PG.column(PG.jsonb(StoredAlertMaintenanceSchedule), { name: "schedule_json" }),
		excludeFromBaselines: PG.column(PG.bool, { name: "exclude_from_baselines", default: true }),
		enabled: PG.column(PG.bool, { default: true }),
		/** A one-off window's end; null for a weekly one. Lets scans and the org cap skip ended windows. */
		onceEndsAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "once_ends_at" }),
		/** Bumped by every write to the row; the materialize pass writes only at the revision it read. */
		revision: PG.column(PG.int4, { default: 1 }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		createdBy: PG.column(PG.text, { name: "created_by" }),
		updatedBy: PG.column(PG.text, { name: "updated_by" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_maintenance_windows_org_idx", ["orgId"]),
		PG.index("alert_maintenance_windows_enabled_idx", ["enabled", "id"]),
	],
	tenantColumn: "orgId",
})

/**
 * The Linear issue a `linear` destination keeps for one alert thread (a rule and group).
 * A trigger comments on the thread's open issue, or reopens one closed within a day,
 * instead of opening another. The row is replaced when a later trigger opens a fresh issue.
 */
export const AlertLinearIssues = PG.table("alert_linear_issues", {
	columns: {
		id: PG.text,
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		destinationId: PG.column(PG.brand(PG.text, AlertDestinationId), { name: "destination_id" }),
		/** `<ruleId>:<groupKey>`, or the delivery's dedupe key when it has no rule. */
		threadKey: PG.column(PG.text, { name: "thread_key" }),
		/** The destination's team when the issue was opened; a different team today means a new issue. */
		linearTeamId: PG.column(PG.text, { name: "linear_team_id" }),
		/** Linear's issue UUID, which Maple chose so a retried create cannot duplicate it. */
		linearIssueId: PG.column(PG.text, { name: "linear_issue_id" }),
		/** e.g. `ENG-123`. */
		linearIdentifier: PG.column(PG.text, { name: "linear_identifier" }),
		linearUrl: PG.column(PG.text, { name: "linear_url" }),
		incidentId: PG.column(PG.nullable(PG.text), { name: "incident_id" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
	},
	primaryKey: ["id"],
	indexes: [
		PG.uniqueIndex("alert_linear_issues_thread_idx", ["destinationId", "threadKey"]),
		PG.index("alert_linear_issues_org_idx", ["orgId"]),
	],
	foreignKeys: [
		PG.foreignKey({
			columns: ["destinationId"],
			references: AlertDestinations,
			foreignColumns: ["id"],
			onDelete: "cascade",
		}),
	],
	tenantColumn: "orgId",
})

export type AlertDestinationRow = PG.SelectRowOf<typeof AlertDestinations>
export type AlertRuleRow = PG.SelectRowOf<typeof AlertRules>
export type AlertRuleStateRow = PG.SelectRowOf<typeof AlertRuleStates>
export type AlertIncidentRow = PG.SelectRowOf<typeof AlertIncidents>
export type AlertDeliveryEventRow = PG.SelectRowOf<typeof AlertDeliveryEvents>
export type AlertDeliverySendRow = PG.SelectRowOf<typeof AlertDeliverySends>
export type AlertSilenceRow = PG.SelectRowOf<typeof AlertSilences>
export type AlertMaintenanceWindowRow = PG.SelectRowOf<typeof AlertMaintenanceWindows>
