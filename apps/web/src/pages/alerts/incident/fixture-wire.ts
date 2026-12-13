/** The incident page's wire fixtures: what the API answers for one incident, shared by tests and the lab. */
import { AlertRuleId, AlertRulePreviewResponse, AlertSilenceId } from "@maple/domain/http"
import {
	encodePublicId,
	PublicIdPrefixes,
	V2AlertIncident,
	type V2AlertSilence,
	type V2Investigation,
} from "@maple/domain/http/v2"
import { Number as Num, DateTime, Array as Arr, Schema } from "effect"
import { buildAlertsLabFixture } from "../../../lab/alerts-fixture"
import type { CheckSummary } from "../model/shared/check-summary"
import { INCIDENT_ID, NOW, ruleRow } from "../../../kit/alert-test-rows"

const MINUTE = 60_000

/** Rule 2's p95 latency around the incident: healthy, then over its 800ms threshold. */
export const incidentPreview = (nowMs = NOW): AlertRulePreviewResponse =>
	Schema.decodeSync(AlertRulePreviewResponse)({
		bucketSeconds: 300,
		windowMinutes: 5,
		threshold: 800,
		thresholdUpper: null,
		thresholds: [
			{ severity: "critical", value: 800, upper: null, recoveryValue: null, destinationIds: [] },
		],
		comparator: "gt",
		truncatedToStart: null,
		series: [
			{
				groupKey: "__total__",
				points: Arr.map(Arr.range(0, 23), (i) => {
					const value =
						i < 10
							? Num.sum(420, Num.multiply(Num.remainder(i, 3), 20))
							: Num.sum(1600, Num.multiply(Num.remainder(i, 4), 80))
					return {
						bucket: DateTime.formatIso(
							DateTime.makeUnsafe(
								Num.subtract(
									nowMs,
									Num.multiply(Num.multiply(Num.subtract(23, i), 5), MINUTE),
								),
							),
						),
						value,
						sampleCount: 300,
						status: value > 800 ? "breached" : "healthy",
					}
				}),
			},
		],
		wouldFire: [],
	})

/** What the evaluator recorded for rule 2 over the same range. */
export const incidentChecks = (nowMs = NOW): CheckSummary => ({
	bucketSeconds: 300,
	totals: { total: 30, breached: 20, healthy: 10, skipped: 0, error: 0, transitions: 1 },
	points: Arr.map([30, 20, 10], (minutesAgo) => ({
		bucket: DateTime.formatIso(
			DateTime.makeUnsafe(Num.subtract(nowMs, Num.multiply(minutesAgo, MINUTE))),
		),
		groupKey: "all",
		totalCount: 10,
		breachedCount: minutesAgo > 25 ? 0 : 10,
		healthyCount: minutesAgo > 25 ? 10 : 0,
		skippedCount: 0,
		errorCount: 0,
		transitionCount: 0,
		observedValue: minutesAgo > 25 ? 420 : 1700,
		threshold: 800,
	})),
})

/** A silence on rule 2 that is in force at `nowMs` and runs an hour. */
export const incidentSilence = (nowMs = NOW): V2AlertSilence => ({
	id: Schema.decodeSync(AlertSilenceId)("22222222-2222-4222-8222-222222222222"),
	object: "alert_silence",
	reason: "Deploy",
	matchers: { rule_ids: [Schema.decodeSync(AlertRuleId)(ruleRow(2).id)] },
	status: "active",
	starts_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(nowMs, 10_000))),
	ends_at: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(nowMs, Num.multiply(60, MINUTE)))),
	maintenance_window_id: null,
	created_by: "user_1",
	created_at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
	updated_at: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
})

/** The incident's investigation, as the lab's alerts fixture builds it. */
export const incidentInvestigation = (nowMs = NOW): V2Investigation =>
	buildAlertsLabFixture(nowMs).incident.investigation

/** The API's answer for the page's incident: its `inc_` id decodes back to the row's id. */
export const incidentAnswer = (
	fields: Partial<{ acknowledgedAt: string | null; status: "open" | "resolved" }> = {},
) =>
	Schema.decodeSync(V2AlertIncident)({
		id: encodePublicId(PublicIdPrefixes.alertIncident, INCIDENT_ID),
		object: "alert_incident",
		rule_id: "alrt_gU26thvJECdQvu54Ad9jiz",
		rule_name: "x",
		group_key: null,
		signal_type: "error_rate",
		severity: "critical",
		peak_severity: null,
		status: fields.status ?? "open",
		comparator: "gt",
		threshold: 1,
		threshold_upper: null,
		first_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
		last_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
		resolved_at: fields.status === "resolved" ? DateTime.formatIso(DateTime.makeUnsafe(NOW)) : null,
		last_observed_value: null,
		last_sample_count: null,
		dedupe_key: "d",
		last_delivered_event_type: null,
		last_notified_at: null,
		hold_reason: null,
		held_since: null,
		acknowledged_at: fields.acknowledgedAt ?? null,
		acknowledged_by: fields.acknowledgedAt == null ? null : { user_id: "user_dana", name: "Dana Kim" },
		acknowledged_via: fields.acknowledgedAt == null ? null : "web",
		first_acknowledged_at: fields.acknowledgedAt ?? null,
		error_issue_id: null,
		escalation: null,
		silence_id: null,
		silenced_at: null,
	})
