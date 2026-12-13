/** The anomaly page's wire fixtures: an incident, its signal series and error issues, as the API returns them. */
import { AnomalyIncidentId } from "@maple/domain/http"
import {
	encodePublicId,
	PublicIdPrefixes,
	V2AnomalyIncident,
	V2AnomalyIncidentTimeseries,
	V2ErrorIssue,
} from "@maple/domain/http/v2"
import { DateTime, Number as Num, Array as Arr, Schema } from "effect"

export const ANOMALY_UUID = "0199a060-0000-7000-8000-000000000001"
export const ANOMALY_ID = Schema.decodeSync(AnomalyIncidentId)(ANOMALY_UUID)
export const ANOMALY_NOW = Date.UTC(2026, 9, 1, 12)
export const LINKED_ISSUE = "iss_YoxMYDoXSr3tsBZyBLmNMv"

const BASE = {
	id: encodePublicId(PublicIdPrefixes.anomalyIncident, ANOMALY_ID),
	object: "anomaly_incident",
	detector_key: "latency_p95:payment-svc:production",
	signal_type: "latency_p95",
	service_name: "payment-svc",
	deployment_env: "production",
	fingerprint_hash: null,
	error_issue_id: null,
	status: "open",
	severity: "critical",
	opened_value: 1620,
	baseline_median: 412,
	baseline_sigma: 100,
	threshold_value: 640,
	last_observed_value: 1840,
	last_sample_count: 3100,
	first_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 3_600_000))),
	last_triggered_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 60_000))),
	resolved_at: null,
	resolve_reason: null,
	triage_status: "completed",
	fingerprints: [],
	reopen_count: 0,
	last_reopened_at: null,
}

/** The open p95 latency anomaly on payment-svc, with `overrides` on its wire fields. */
export const anomalyIncident = (overrides: Readonly<Record<string, unknown>> = {}): V2AnomalyIncident =>
	Schema.decodeUnknownSync(V2AnomalyIncident)({ ...BASE, ...overrides })

/** The incident resolved by the detector an hour after it opened. */
export const RESOLVED = {
	status: "resolved",
	resolved_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 600_000))),
	resolve_reason: "returned_to_baseline",
	triage_status: "none",
} as const

/** An error spike grouping two fingerprints, reopened twice. */
export const ERROR_SPIKE = {
	signal_type: "error_spike",
	detector_key: "error_spike:payment-svc:production:fp_primary",
	fingerprint_hash: "fp_primary",
	severity: "warning",
	opened_value: 40,
	baseline_median: 4,
	threshold_value: 20,
	last_observed_value: 52,
	reopen_count: 2,
	last_reopened_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 1_200_000))),
	fingerprints: [
		{
			fingerprint_hash: "fp_primary",
			error_issue_id: LINKED_ISSUE,
			opened_value: 40,
			last_value: 52,
			severity: "critical",
			attached_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 3_600_000))),
			resolved_at: null,
		},
		{
			fingerprint_hash: "fp_second",
			error_issue_id: null,
			opened_value: 12,
			last_value: 19,
			severity: "warning",
			attached_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 1_800_000))),
			resolved_at: null,
		},
	],
} as const

/** The signal around the incident, one bucket a minute; `empty` has no buckets. */
export const anomalyTimeseries = (empty = false): V2AnomalyIncidentTimeseries =>
	Schema.decodeSync(V2AnomalyIncidentTimeseries)({
		object: "anomaly_incident.timeseries",
		signal_type: "latency_p95",
		unit: "milliseconds",
		bucket_seconds: 60,
		buckets: empty
			? []
			: Arr.map(Arr.range(0, 11), (index) => ({
					bucket: DateTime.formatIso(
						DateTime.makeUnsafe(
							Num.subtract(ANOMALY_NOW, Num.multiply(Num.subtract(12, index), 300_000)),
						),
					),
					value:
						index < 6
							? Num.sum(400, Num.multiply(index, 5))
							: Num.sum(1500, Num.multiply(index, 30)),
					sample_count: 250,
				})),
		baseline_median: 412,
		threshold_value: 640,
	})

/** An error issue on payment-svc; `claimed` puts an agent on it. */
export const errorIssue = (
	id: string,
	exceptionType: string,
	options: Readonly<{ message?: string; claimed?: boolean }> = {},
): V2ErrorIssue =>
	Schema.decodeSync(V2ErrorIssue)({
		id,
		object: "error_issue",
		kind: "error",
		fingerprint_hash: "1",
		service_name: "payment-svc",
		exception_type: exceptionType,
		exception_message: options.message ?? "",
		error_label: exceptionType,
		top_frame: "",
		workflow_state: options.claimed === true ? "in_progress" : "triage",
		priority: 1,
		severity: "critical",
		severity_source: "detector",
		source_ref: null,
		assigned_actor:
			options.claimed === true
				? {
						type: "agent",
						id: encodePublicId(PublicIdPrefixes.actor, "0199a060-0000-7000-8000-0000000000a1"),
						user_id: null,
						agent_name: "maple-triage",
						model: "claude-sonnet",
						capabilities: [],
						last_active_at: null,
					}
				: null,
		lease_holder: null,
		lease_expires_at: null,
		claimed_at: null,
		notes: null,
		first_seen_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 7_200_000))),
		last_seen_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(ANOMALY_NOW, 60_000))),
		occurrence_count: 12,
		resolved_at: null,
		last_resolved_at: null,
		last_regressed_at: null,
		regression_count: 0,
		resolved_versions: [],
		snooze_until: null,
		archived_at: null,
		has_open_incident: false,
		comment_count: 0,
		open_pull_request_count: 0,
		merged_pull_request_count: 0,
	})

/** The issues the link dialog lists. */
export const LINK_ISSUES: ReadonlyArray<V2ErrorIssue> = [
	errorIssue("iss_YoxMYDoXSr3tsBZyBLmNMw", "NullPointer", { message: "cart was null" }),
	errorIssue("iss_YoxMYDoXSr3tsBZyBLmNMx", "ConnectionTimeout"),
]
