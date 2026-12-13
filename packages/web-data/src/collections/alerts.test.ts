import { assert, describe, it } from "@effect/vitest"
import {
	encodePublicId,
	PublicIdPrefixes,
	V2AlertDestination,
	V2AlertIncident,
	V2AlertRule,
} from "@maple/domain/http/v2"
import { Option, Array as Arr, Schema } from "effect"

import {
	type AlertDestinationRow,
	type AlertIncidentRow,
	type AlertRuleRow,
	type AlertRuleStateRow,
	buildRuleStatesByRuleId,
	rowToAlertDestinationDocument,
	rowToAlertIncidentDocument,
	rowToAlertRuleDocument,
	rowsToAlertDestinationDocuments,
	rowsToAlertIncidentDocuments,
	rowsToAlertRuleDocuments,
	v2AlertDestinationToRow,
	v2AlertIncidentToRow,
	v2AlertRuleToRow,
	v2AlertRuleToStateRow,
} from "./alerts"
import { onUndecodableRow, type UndecodableRow } from "./live-row"

const RULE_ID = "99999999-8888-4777-8666-555544443333"
const INCIDENT_ID = "aaaa1111-2222-4333-8444-555566667777"
const DEST_ID = "abababab-cdcd-4efe-8aba-121212121212"
const PAGER_ID = "cdcdcdcd-abab-4efe-8aba-343434343434"

const ruleRow: AlertRuleRow = {
	id: RULE_ID,
	org_id: "org_1",
	name: "High error rate",
	notes: null,
	notification_template_json: null,
	enabled: true,
	severity: "warning",
	service_names_json: ["checkout", "api"],
	exclude_service_names_json: null,
	environments_json: ["production"],
	tags_json: ["prod"],
	signal_type: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	threshold_upper: null,
	thresholds_json: [
		{ severity: "warning", value: 0.05, upper: null, recoveryValue: null, destinationIds: [DEST_ID] },
	],
	window_minutes: 5,
	minimum_sample_count: 10,
	consecutive_breaches_required: 2,
	consecutive_healthy_required: 2,
	renotify_interval_minutes: 30,
	apdex_threshold_ms: null,
	query_builder_draft_json: null,
	raw_query_sql: null,
	reducer: "avg",
	group_by: null,
	destination_ids_json: [DEST_ID],
	query_spec_json: null,
	sample_count_strategy: null,
	no_data_behavior: "skip",
	last_scheduled_at: null,
	created_at: "2026-06-01T00:00:00.000Z",
	updated_at: "2026-07-04T00:00:00.000Z",
	created_by: "user_1",
	updated_by: "user_2",
}

const rule = (row: AlertRuleRow, states: Map<string, AlertRuleStateRow>) =>
	Option.getOrThrow(rowToAlertRuleDocument(row, states))
const incident = (row: AlertIncidentRow) => Option.getOrThrow(rowToAlertIncidentDocument(row))

describe("buildRuleStatesByRuleId", () => {
	const base: AlertRuleStateRow = {
		org_id: "org_1",
		rule_id: RULE_ID,
		group_key: "__total__",
		consecutive_breaches: 0,
		consecutive_healthy: 0,
		last_status: null,
		last_value: null,
		last_sample_count: null,
		last_evaluated_at: "2026-07-04T00:00:00.000Z",
		last_error: null,
		updated_at: "2026-07-04T00:00:00.000Z",
	}

	it("prefers the state row carrying a non-null last_error", () => {
		const withError: AlertRuleStateRow = { ...base, group_key: "svc:a", last_error: "boom" }
		const map = buildRuleStatesByRuleId([base, withError])
		assert.strictEqual(map.get(RULE_ID)?.last_error, "boom")
	})

	it("keeps the first-seen state when none carry an error", () => {
		const map = buildRuleStatesByRuleId([base, { ...base, group_key: "svc:a" }])
		assert.strictEqual(map.get(RULE_ID)?.group_key, "__total__")
	})
})

describe("rowToAlertRuleDocument", () => {
	it("maps snake_case columns, decodes json arrays, and joins evaluation state", () => {
		const states = buildRuleStatesByRuleId([
			{
				org_id: "org_1",
				rule_id: RULE_ID,
				group_key: "__total__",
				consecutive_breaches: 1,
				consecutive_healthy: 0,
				last_status: "breaching",
				last_value: 0.2,
				last_sample_count: 100,
				last_evaluated_at: "2026-07-04T01:00:00.000Z",
				last_error: "evaluation failed",
				updated_at: "2026-07-04T01:00:00.000Z",
			},
		])
		const doc = rule(ruleRow, states)
		assert.strictEqual(doc.id, RULE_ID)
		assert.strictEqual(doc.name, "High error rate")
		assert.strictEqual(doc.enabled, true)
		assert.strictEqual(doc.severity, "warning")
		assert.strictEqual(doc.signalType, "error_rate")
		assert.strictEqual(doc.comparator, "gt")
		assert.strictEqual(doc.threshold, 0.05)
		assert.strictEqual(doc.windowMinutes, 5)
		assert.deepStrictEqual(doc.serviceNames, ["checkout", "api"])
		assert.deepStrictEqual(doc.excludeServiceNames, [])
		assert.deepStrictEqual(doc.tags, ["prod"])
		assert.deepStrictEqual(Arr.map(doc.destinationIds, String), [DEST_ID])
		assert.strictEqual(doc.groupBy, null)
		assert.strictEqual(doc.rawQueryReducer, null) // signal_type !== "raw_query"
		assert.strictEqual(doc.notificationTemplate, null)
		assert.strictEqual(doc.createdBy, "user_1")
		assert.strictEqual(doc.updatedBy, "user_2")
		assert.strictEqual(doc.createdAt, "2026-06-01T00:00:00.000Z")
		assert.strictEqual(doc.lastEvaluationError, "evaluation failed")
		assert.strictEqual(doc.lastEvaluatedAt, "2026-07-04T01:00:00.000Z")
	})

	it("leaves evaluation fields null when the rule has no state row", () => {
		const doc = rule(ruleRow, new Map())
		assert.strictEqual(doc.lastEvaluationError, null)
		assert.strictEqual(doc.lastEvaluatedAt, null)
	})

	it("decodes the raw_query reducer only for raw_query rules", () => {
		const doc = rule({ ...ruleRow, signal_type: "raw_query", reducer: "sum" }, new Map())
		assert.strictEqual(doc.signalType, "raw_query")
		assert.strictEqual(doc.rawQueryReducer, "sum")
	})

	it("reads a migrated single-tier row", () => {
		const doc = rule(ruleRow, new Map())
		assert.deepStrictEqual<unknown>(doc.thresholds, [
			{ severity: "warning", value: 0.05, upper: null, recoveryValue: null, destinationIds: [DEST_ID] },
		])
		assert.strictEqual(doc.breachesOutOf, null)
	})

	it("reads stored tiers lowest first and derives the single-threshold fields from them", () => {
		const doc = rule(
			{
				...ruleRow,
				thresholds_json: [
					{
						severity: "critical",
						value: 0.2,
						upper: null,
						recoveryValue: 0.1,
						destinationIds: [PAGER_ID],
					},
					{
						severity: "warning",
						value: 0.05,
						upper: null,
						recoveryValue: null,
						destinationIds: [DEST_ID],
					},
				],
				breaches_out_of: 5,
			},
			new Map(),
		)
		assert.deepStrictEqual(
			Arr.map(doc.thresholds, (tier) => [tier.severity, tier.value, tier.recoveryValue]),
			[
				["warning", 0.05, null],
				["critical", 0.2, 0.1],
			],
		)
		assert.strictEqual(doc.severity, "critical")
		assert.strictEqual(doc.threshold, 0.05)
		assert.deepStrictEqual<unknown>([...doc.destinationIds], [DEST_ID, PAGER_ID])
		assert.strictEqual(doc.breachesOutOf, 5)
	})

	it.each([
		["signal type", { signal_type: "a_future_signal" }],
		["comparator", { comparator: "approx" }],
		["missing tier list", { thresholds_json: null }],
		["window", { window_minutes: 0 }],
		["group by", { group_by: "not json" }],
	])("drops a row with an unknown %s instead of throwing", (_field, patch) => {
		assert.isTrue(Option.isNone(rowToAlertRuleDocument({ ...ruleRow, ...patch }, new Map())))
	})

	it("drops a rule whose stored tiers it cannot read rather than misreading the legacy columns", () => {
		const stored = [
			{ severity: "page", value: 0.2, upper: null, recoveryValue: null, destinationIds: [] },
		]
		assert.isTrue(
			Option.isNone(rowToAlertRuleDocument({ ...ruleRow, thresholds_json: stored }, new Map())),
		)
	})

	it("reads a stored group_by", () => {
		const doc = rule({ ...ruleRow, group_by: '["service.name"]' }, new Map())
		assert.deepStrictEqual<unknown>(doc.groupBy, ["service.name"])
	})

	it("keeps the readable rules when one is not", () => {
		const future = { ...ruleRow, id: "future-rule", signal_type: "a_future_signal" }
		const docs = rowsToAlertRuleDocuments([future, ruleRow], new Map())
		assert.deepStrictEqual(
			Arr.map(docs, (doc) => doc.id),
			[RULE_ID],
		)
	})
})

describe("rowToAlertIncidentDocument", () => {
	const incidentRow: AlertIncidentRow = {
		id: INCIDENT_ID,
		org_id: "org_1",
		rule_id: RULE_ID,
		incident_key: "key-1",
		rule_name: "High error rate",
		group_key: null,
		signal_type: "error_rate",
		severity: "critical",
		status: "open",
		comparator: "gt",
		threshold: 0.05,
		threshold_upper: null,
		first_triggered_at: "2026-07-04T00:00:00.000Z",
		last_triggered_at: "2026-07-04T01:00:00.000Z",
		resolved_at: null,
		last_observed_value: 0.3,
		last_sample_count: 200,
		last_evaluated_at: "2026-07-04T01:00:00.000Z",
		dedupe_key: "dk-1",
		last_delivered_event_type: "trigger",
		last_notified_at: "2026-07-04T01:00:00.000Z",
		hold_reason: null,
		held_since: null,
		error_issue_id: null,
		created_at: "2026-07-04T00:00:00.000Z",
		updated_at: "2026-07-04T01:00:00.000Z",
	}

	it("maps a raw alert_incidents row", () => {
		const doc = incident(incidentRow)
		assert.strictEqual(doc.id, INCIDENT_ID)
		assert.strictEqual(doc.ruleId, RULE_ID)
		assert.strictEqual(doc.status, "open")
		assert.strictEqual(doc.severity, "critical")
		assert.strictEqual(doc.lastDeliveredEventType, "trigger")
		assert.strictEqual(doc.resolvedAt, null)
		assert.strictEqual(doc.errorIssueId, null)
		assert.strictEqual(doc.firstTriggeredAt, "2026-07-04T00:00:00.000Z")
		assert.strictEqual(doc.holdReason, null)
		assert.strictEqual(doc.heldSince, null)
	})

	it("carries an incident's labels and drops ones it cannot read", () => {
		const labelled = incident({
			...incidentRow,
			labels_json: { service: "checkout", environment: "production" },
		})
		assert.deepStrictEqual(labelled.labels, { service: "checkout", environment: "production" })
		const unreadable = incident({ ...incidentRow, labels_json: { service: 42 } })
		assert.strictEqual(unreadable.status, "open")
		assert.isUndefined(unreadable.labels)
		assert.isUndefined(incident(incidentRow).labels)
	})

	it("maps a held row's hold reason and timestamp", () => {
		const doc = incident({
			...incidentRow,
			hold_reason: "volume_collapsed",
			held_since: "2026-07-04T00:40:00.000Z",
		})
		assert.strictEqual(doc.status, "open")
		assert.strictEqual(doc.holdReason, "volume_collapsed")
		assert.strictEqual(doc.heldSince, "2026-07-04T00:40:00.000Z")
	})

	it("drops a row carrying a value a newer server added, and reports it once", () => {
		const reports: Array<UndecodableRow> = []
		const unsubscribe = onUndecodableRow((row) => reports.push(row))
		const future = { ...incidentRow, id: "future-signal-incident", signal_type: "a_future_signal" }
		assert.isTrue(Option.isNone(rowToAlertIncidentDocument(future)))
		// Live queries re-map on every change: the same row is reported once.
		const docs = rowsToAlertIncidentDocuments([future, incidentRow])
		unsubscribe()
		assert.deepStrictEqual(
			Arr.map(docs, (doc) => doc.id),
			[INCIDENT_ID],
		)
		assert.deepStrictEqual(
			Arr.map(reports, (row) => [row.collection, row.rowId]),
			[["alert_incidents", "future-signal-incident"]],
		)
	})

	it("keeps an unheard report for a listener that subscribes later", () => {
		const early = { ...incidentRow, id: "early-incident", signal_type: "a_future_signal" }
		assert.isTrue(Option.isNone(rowToAlertIncidentDocument(early)))
		const reports: Array<string> = []
		const unsubscribe = onUndecodableRow((row) => reports.push(row.rowId))
		rowToAlertIncidentDocument(early)
		unsubscribe()
		assert.deepStrictEqual(reports, ["early-incident"])
	})

	it.each([
		["severity", { severity: "page" }],
		["peak severity", { peak_severity: "page" }],
		["status", { status: "snoozed" }],
		["comparator", { comparator: "approx" }],
		["event type", { last_delivered_event_type: "escalate_again" }],
		["hold reason", { hold_reason: "maintenance" }],
		["timestamp", { first_triggered_at: "yesterday" }],
	])("drops a row with an unknown %s instead of throwing", (_field, patch) => {
		assert.isTrue(Option.isNone(rowToAlertIncidentDocument({ ...incidentRow, ...patch })))
	})
})

describe("rowToAlertDestinationDocument", () => {
	const base: AlertDestinationRow = {
		id: DEST_ID,
		org_id: "org_1",
		name: "Ops Telegram",
		type: "telegram",
		enabled: true,
		// Only the public config the browser renders — no secrets (those live in
		// the excluded encrypted columns, which the shape never projects).
		config_json: { summary: "Telegram chat -100123", channelLabel: "-100123" },
		last_tested_at: "2026-07-04T00:00:00.000Z",
		last_test_error: null,
		disabled_at: null,
		disabled_reason: null,
		created_at: "2026-06-01T00:00:00.000Z",
		updated_at: "2026-07-04T00:00:00.000Z",
	}

	const toDocument = (row: AlertDestinationRow) => Option.getOrThrow(rowToAlertDestinationDocument(row))

	it("maps a raw alert_destinations row and derives the public config", () => {
		const doc = toDocument(base)
		assert.strictEqual(doc.id, DEST_ID)
		assert.strictEqual(doc.name, "Ops Telegram")
		assert.strictEqual(doc.type, "telegram")
		assert.strictEqual(doc.enabled, true)
		assert.strictEqual(doc.summary, "Telegram chat -100123")
		assert.strictEqual(doc.channelLabel, "-100123")
		assert.strictEqual(doc.lastTestedAt, "2026-07-04T00:00:00.000Z")
		assert.strictEqual(doc.lastTestError, null)
		assert.strictEqual(doc.createdAt, "2026-06-01T00:00:00.000Z")
	})

	it("carries why Maple auto-disabled a destination", () => {
		const doc = toDocument({
			...base,
			enabled: false,
			disabled_at: "2026-07-05T00:00:00.000Z",
			disabled_reason: "delivery failed with 404",
		})
		assert.strictEqual(doc.disabledAt, "2026-07-05T00:00:00.000Z")
		assert.strictEqual(doc.disabledReason, "delivery failed with 404")
	})

	it("falls back to the server's invalid-config summary when config_json is unusable", () => {
		const doc = toDocument({ ...base, config_json: { nope: true } })
		assert.strictEqual(doc.summary, "Invalid destination config")
		assert.strictEqual(doc.channelLabel, null)
	})

	it("leaves lastTestedAt null when the destination was never tested", () => {
		const doc = toDocument({ ...base, last_tested_at: null })
		assert.strictEqual(doc.lastTestedAt, null)
	})

	it("drops a row whose type this build no longer knows instead of throwing", () => {
		const retired = { ...base, id: PAGER_ID, type: "hazel-oauth" }
		assert.isTrue(Option.isNone(rowToAlertDestinationDocument(retired)))
		const docs = rowsToAlertDestinationDocuments([retired, base])
		assert.deepStrictEqual(
			Arr.map(docs, (doc) => doc.id),
			[DEST_ID],
		)
	})
})

describe("v2 alert HTTP fallback row adapters", () => {
	it("round-trips a V2AlertRule through v2AlertRuleToRow and synthetic state row", () => {
		const v2Rule = Schema.decodeSync(V2AlertRule)({
			id: encodePublicId(PublicIdPrefixes.alertRule, RULE_ID),
			object: "alert_rule",
			name: "Checkout error rate",
			notes: "Page checkout on-call",
			notification_template: null,
			enabled: true,
			severity: "critical",
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recovery_value: 0.01,
					destination_ids: [encodePublicId(PublicIdPrefixes.alertDestination, DEST_ID)],
					escalation_chain_id: null,
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recovery_value: null,
					destination_ids: [encodePublicId(PublicIdPrefixes.alertDestination, PAGER_ID)],
					escalation_chain_id: null,
				},
			],
			service_names: ["checkout"],
			exclude_service_names: ["canary"],
			environments: ["production"],
			tags: ["team:checkout"],
			group_by: ["service.name"],
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.02,
			threshold_upper: null,
			window_minutes: 5,
			evaluation_interval_minutes: 1,
			slowed_interval_minutes: null,
			slowed_at: null,
			minimum_sample_count: 20,
			consecutive_breaches_required: 2,
			breaches_out_of: 3,
			consecutive_healthy_required: 2,
			renotify_interval_minutes: 30,
			apdex_threshold_ms: null,
			query_builder_draft: null,
			raw_query_sql: null,
			raw_query_reducer: null,
			destination_ids: [
				encodePublicId(PublicIdPrefixes.alertDestination, DEST_ID),
				encodePublicId(PublicIdPrefixes.alertDestination, PAGER_ID),
			],
			no_data_behavior: "skip",
			alert_on_no_data: false,
			last_evaluation_error: "Query timed out",
			last_evaluation_error_kind: "query_too_slow",
			last_evaluated_at: "2026-07-04T00:05:00.000Z",
			last_scheduled_at: "2026-07-04T00:05:00.000Z",
			created_at: "2026-06-01T00:00:00.000Z",
			updated_at: "2026-07-04T00:00:00.000Z",
			created_by: "user_1",
			updated_by: "user_2",
		})

		const row = v2AlertRuleToRow("org_1", v2Rule)
		const stateRow = v2AlertRuleToStateRow("org_1", v2Rule)
		assert.isNotNull(stateRow)
		assert.strictEqual(stateRow?.last_status, "error")
		const doc = rule(row, buildRuleStatesByRuleId(stateRow !== null ? [stateRow] : []))
		assert.strictEqual(doc.id, RULE_ID)
		assert.strictEqual(doc.name, "Checkout error rate")
		assert.strictEqual(doc.notes, "Page checkout on-call")
		assert.deepStrictEqual(doc.serviceNames, ["checkout"])
		assert.deepStrictEqual(doc.excludeServiceNames, ["canary"])
		assert.deepStrictEqual(doc.groupBy, ["service.name"])
		assert.strictEqual(doc.thresholds.length, 2)
		assert.strictEqual(doc.lastEvaluationError, "Query timed out")
		assert.strictEqual(doc.lastEvaluationErrorKind, "query_too_slow")
		assert.strictEqual(doc.lastEvaluatedAt, "2026-07-04T00:05:00.000Z")

		const noErrorStateRow = v2AlertRuleToStateRow("org_1", {
			...v2Rule,
			last_evaluation_error: null,
			last_evaluation_error_kind: null,
		})
		assert.isNotNull(noErrorStateRow)
		assert.strictEqual(noErrorStateRow?.last_status, null)
		assert.strictEqual(noErrorStateRow?.last_evaluated_at, "2026-07-04T00:05:00.000Z")
	})

	it("returns null synthetic state row when a V2AlertRule has never been evaluated", () => {
		const v2Rule = Schema.decodeSync(V2AlertRule)({
			id: encodePublicId(PublicIdPrefixes.alertRule, RULE_ID),
			object: "alert_rule",
			name: "Fresh rule",
			notes: null,
			notification_template: null,
			enabled: true,
			severity: "warning",
			thresholds: [
				{
					severity: "warning",
					value: 0.05,
					upper: null,
					recovery_value: null,
					destination_ids: [],
					escalation_chain_id: null,
				},
			],
			service_names: [],
			exclude_service_names: [],
			environments: [],
			tags: [],
			group_by: null,
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			threshold_upper: null,
			window_minutes: 5,
			evaluation_interval_minutes: null,
			slowed_interval_minutes: null,
			slowed_at: null,
			minimum_sample_count: 10,
			consecutive_breaches_required: 1,
			breaches_out_of: null,
			consecutive_healthy_required: 1,
			renotify_interval_minutes: 60,
			apdex_threshold_ms: null,
			query_builder_draft: null,
			raw_query_sql: null,
			raw_query_reducer: null,
			destination_ids: [],
			no_data_behavior: "skip",
			alert_on_no_data: false,
			last_evaluation_error: null,
			last_evaluation_error_kind: null,
			last_evaluated_at: null,
			last_scheduled_at: null,
			created_at: "2026-06-01T00:00:00.000Z",
			updated_at: "2026-07-04T00:00:00.000Z",
			created_by: "user_1",
			updated_by: "user_2",
		})
		assert.isNull(v2AlertRuleToStateRow("org_1", v2Rule))
	})

	it("round-trips a V2AlertIncident through v2AlertIncidentToRow", () => {
		const v2Incident = Schema.decodeSync(V2AlertIncident)({
			id: encodePublicId(PublicIdPrefixes.alertIncident, INCIDENT_ID),
			object: "alert_incident",
			rule_id: encodePublicId(PublicIdPrefixes.alertRule, RULE_ID),
			rule_name: "Checkout error rate",
			group_key: "checkout",
			signal_type: "error_rate",
			severity: "critical",
			peak_severity: "critical",
			status: "open",
			comparator: "gt",
			threshold: 0.05,
			threshold_upper: null,
			first_triggered_at: "2026-07-04T00:00:00.000Z",
			last_triggered_at: "2026-07-04T00:05:00.000Z",
			resolved_at: null,
			last_observed_value: 0.12,
			last_sample_count: 200,
			dedupe_key: "k1",
			last_delivered_event_type: "trigger",
			last_notified_at: "2026-07-04T00:00:05.000Z",
			hold_reason: null,
			held_since: null,
			acknowledged_at: "2026-07-04T00:02:00.000Z",
			acknowledged_by: { user_id: "user_1", name: "Dana Kim" },
			acknowledged_via: "slack",
			first_acknowledged_at: "2026-07-04T00:02:00.000Z",
			error_issue_id: null,
			escalation: null,
			silence_id: null,
			silenced_at: null,
		})

		const doc = incident(v2AlertIncidentToRow("org_1", v2Incident))
		assert.strictEqual(doc.id, INCIDENT_ID)
		assert.strictEqual(doc.ruleId, RULE_ID)
		assert.strictEqual(doc.acknowledgedByName, "Dana Kim")
		assert.strictEqual(doc.acknowledgedVia, "slack")
		assert.strictEqual(doc.lastObservedValue, 0.12)
	})

	it("round-trips a V2AlertDestination through v2AlertDestinationToRow", () => {
		const v2Dest = Schema.decodeSync(V2AlertDestination)({
			id: encodePublicId(PublicIdPrefixes.alertDestination, DEST_ID),
			object: "alert_destination",
			name: "On-call PagerDuty",
			type: "pagerduty",
			enabled: true,
			summary: "PagerDuty Events API v2",
			channel_label: null,
			member_user_ids: null,
			last_tested_at: "2026-07-04T00:00:00.000Z",
			last_test_error: null,
			created_at: "2026-06-01T00:00:00.000Z",
			updated_at: "2026-07-04T00:00:00.000Z",
		})

		const doc = Option.getOrThrow(rowToAlertDestinationDocument(v2AlertDestinationToRow("org_1", v2Dest)))
		assert.strictEqual(doc.id, DEST_ID)
		assert.strictEqual(doc.name, "On-call PagerDuty")
		assert.strictEqual(doc.type, "pagerduty")
		assert.strictEqual(doc.summary, "PagerDuty Events API v2")
		assert.strictEqual(doc.lastTestedAt, "2026-07-04T00:00:00.000Z")
	})
})
