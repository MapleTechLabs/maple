import {
	ActorDocument,
	ErrorIncidentDocument,
	ErrorIncidentReason,
	ErrorIssueDetailResponse,
	ErrorIssueDocument,
	ErrorIssueSampleTrace,
	ErrorIssueEnvironment,
	ErrorIssueTimeseriesPoint,
	IsoDateTimeString,
} from "@maple/domain/http"
import {
	V2ErrorIssueListQuery,
	type V2ErrorIssue,
	type V2ErrorIssueActor,
	type V2ErrorIssueDetail,
} from "@maple/domain/http/v2"
import { warehouseDateTimeToIso } from "@maple/query-client"
import { Option, Schema, Array as Arr } from "effect"

const asIso = Schema.decodeUnknownSync(IsoDateTimeString)
const asIsoOrNull = (value: string | null) => (value === null ? null : asIso(value))
const decodeIncidentReason = Schema.decodeUnknownOption(ErrorIncidentReason)

export type ErrorIssueListQuery = typeof V2ErrorIssueListQuery.Type

export interface ServiceOpenIssuesScope {
	/**
	 * Deployment environment to scope the list to (the service list's display
	 * label — the synthetic `"unknown"` is remapped to the raw empty-string
	 * warehouse value here, mirroring `toEnvFilter` in custom-charts.ts).
	 */
	readonly environment?: string
	/** Warehouse-format ("YYYY-MM-DD HH:mm:ss") or ISO datetimes. */
	readonly startTime?: string
	readonly endTime?: string
}

/** Open issues a service page lists at most; a full list may leave some out. */
export const SERVICE_OPEN_ISSUES_LIMIT = 5

export const buildServiceOpenIssuesQuery = (
	serviceName: string,
	scope?: ServiceOpenIssuesScope,
): ErrorIssueListQuery => ({
	service_name: serviceName,
	actionable: "true",
	sort: "severity",
	limit: SERVICE_OPEN_ISSUES_LIMIT,
	// The env filter is resolved against the warehouse's error events, so it is
	// inherently window-scoped — the page's time range rides along only when an
	// environment is selected. The unfiltered panel stays all-time.
	...(!(scope?.environment === undefined)
		? {
				deployment_environment: scope.environment === "unknown" ? "" : scope.environment,
				...(scope.startTime ? { start_time: warehouseDateTimeToIso(scope.startTime) } : undefined),
				...(scope.endTime ? { end_time: warehouseDateTimeToIso(scope.endTime) } : undefined),
			}
		: undefined),
})

export const actorFromV2 = (actor: V2ErrorIssueActor): ActorDocument =>
	new ActorDocument({
		id: actor.id,
		type: actor.type,
		userId: actor.user_id,
		agentName: actor.agent_name,
		model: actor.model,
		capabilities: actor.capabilities,
		lastActiveAt: asIsoOrNull(actor.last_active_at),
	})

export const errorIssueFromV2 = (issue: V2ErrorIssue): ErrorIssueDocument =>
	new ErrorIssueDocument({
		id: issue.id,
		kind: issue.kind,
		fingerprintHash: issue.fingerprint_hash,
		// Absent from an API deployed before merges existed: the issue owns its own hash only.
		fingerprintHashes: issue.fingerprint_hashes ?? [issue.fingerprint_hash],
		serviceName: issue.service_name,
		exceptionType: issue.exception_type,
		exceptionMessage: issue.exception_message,
		errorLabel: issue.error_label,
		topFrame: issue.top_frame,
		workflowState: issue.workflow_state,
		priority: issue.priority,
		severity: issue.severity,
		severitySource: issue.severity_source,
		sourceRef: issue.source_ref,
		assignedActor: issue.assigned_actor === null ? null : actorFromV2(issue.assigned_actor),
		leaseHolder: issue.lease_holder === null ? null : actorFromV2(issue.lease_holder),
		leaseExpiresAt: asIsoOrNull(issue.lease_expires_at),
		claimedAt: asIsoOrNull(issue.claimed_at),
		notes: issue.notes,
		firstSeenAt: asIso(issue.first_seen_at),
		lastSeenAt: asIso(issue.last_seen_at),
		occurrenceCount: issue.occurrence_count,
		resolvedAt: asIsoOrNull(issue.resolved_at),
		lastResolvedAt: asIsoOrNull(issue.last_resolved_at),
		lastRegressedAt: asIsoOrNull(issue.last_regressed_at),
		regressionCount: issue.regression_count,
		resolvedVersions: issue.resolved_versions,
		snoozeUntil: asIsoOrNull(issue.snooze_until),
		archivedAt: asIsoOrNull(issue.archived_at),
		mergedIntoIssueId: issue.merged_into_issue_id ?? null,
		hasOpenIncident: issue.has_open_incident,
		commentCount: issue.comment_count,
		openPullRequestCount: issue.open_pull_request_count,
		mergedPullRequestCount: issue.merged_pull_request_count,
	})

export const errorIssueDetailFromV2 = (detail: V2ErrorIssueDetail): ErrorIssueDetailResponse =>
	new ErrorIssueDetailResponse({
		issue: errorIssueFromV2(detail),
		timeseries: Arr.map(
			detail.timeseries,
			(point) => new ErrorIssueTimeseriesPoint({ bucket: asIso(point.bucket), count: point.count }),
		),
		sampleTraces: Arr.map(
			detail.sample_traces,
			(trace) =>
				new ErrorIssueSampleTrace({
					traceId: Option.fromNullOr(trace.trace_id),
					spanId: Option.fromNullOr(trace.span_id),
					serviceName: trace.service_name,
					timestamp: asIso(trace.timestamp),
					exceptionMessage: trace.exception_message,
					durationMicros: trace.duration_micros,
					deploymentEnv: trace.deployment_environment ?? "",
					serviceVersion: trace.service_version ?? "",
					userId: trace.user_id ?? "",
				}),
		),
		incidents: Arr.map(
			detail.incidents,
			(incident) =>
				new ErrorIncidentDocument({
					id: incident.id,
					issueId: incident.issue_id,
					status: incident.status,
					reason: Option.getOrElse(
						decodeIncidentReason(incident.open_reason),
						() => incident.reason,
					),
					firstTriggeredAt: asIso(incident.first_triggered_at),
					lastTriggeredAt: asIso(incident.last_triggered_at),
					resolvedAt: asIsoOrNull(incident.resolved_at),
					occurrenceCount: incident.occurrence_count,
				}),
		),
		environments: Arr.map(
			detail.environments,
			(env) => new ErrorIssueEnvironment({ name: env.name, count: env.count }),
		),
		latestStacktrace: detail.latest_stacktrace ?? null,
		// Absent from an API deployed before source maps.
		latestStack: detail.latest_stack ?? null,
	})
