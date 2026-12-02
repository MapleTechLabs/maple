/** The incident page's wire fixtures: what the API answers for one incident, shared by tests and the lab. */
import { AlertRuleId, AlertRulePreviewResponse, AlertSilenceId } from "@maple/domain/http"
import type { V2AlertSilence, V2Investigation } from "@maple/domain/http/v2"
import { Array as Arr, Schema } from "effect"
import { buildAlertsLabFixture } from "../../../../lab/alerts-fixture"
import type { CheckSummary } from "../../../../page/alerts/shared/check-summary"
import { NOW, ruleRow } from "../../../../page/kit/alert-test-rows"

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
					const value = i < 10 ? 420 + (i % 3) * 20 : 1600 + (i % 4) * 80
					return {
						bucket: new Date(nowMs - (23 - i) * 5 * MINUTE).toISOString(),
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
		bucket: new Date(nowMs - minutesAgo * MINUTE).toISOString(),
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
	starts_at: new Date(nowMs - 10_000).toISOString(),
	ends_at: new Date(nowMs + 60 * MINUTE).toISOString(),
	maintenance_window_id: null,
	created_by: "user_1",
	created_at: new Date(nowMs).toISOString(),
	updated_at: new Date(nowMs).toISOString(),
})

/** The incident's investigation, as the lab's alerts fixture builds it. */
export const incidentInvestigation = (nowMs = NOW): V2Investigation =>
	buildAlertsLabFixture(nowMs).incident.investigation
