import { HttpApiBuilder } from "effect/http-api"
import type {
	ActorId,
	AnomalyDetectorSettingsDocument,
	AnomalyIncidentDocument,
	AnomalyIncidentTimeseriesResponse,
	ErrorIssueId,
	OrgId,
} from "@maple/domain/http"
import {
	AnomalyDetectorSettingsUpdateRequest,
	AnomalyForbiddenError,
	CurrentTenant,
} from "@maple/domain/http"
import { MapleApiV2, paginateOffsetQuery, timestamp } from "@maple/domain/http/v2"
import type { V2AnomalyIncident, V2AnomalyIncidentTimeseries, V2AnomalySettings } from "@maple/domain/http/v2"
import { Effect, Array as Arr, Option } from "effect"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { toCamelKeys } from "@/routes/v2/wire-keys"
import * as Policy from "@maple/domain/policy"
import { AnomalyDetectionService } from "@maple/backend-alerting/AnomalyDetectionService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"

const toV2Incident = (doc: AnomalyIncidentDocument): V2AnomalyIncident => ({
	id: doc.id,
	object: "anomaly_incident",
	detector_key: doc.detectorKey,
	signal_type: doc.signalType,
	service_name: doc.serviceName,
	deployment_env: doc.deploymentEnv,
	fingerprint_hash: doc.fingerprintHash,
	error_issue_id: doc.errorIssueId,
	status: doc.status,
	severity: doc.severity,
	opened_value: doc.openedValue,
	baseline_median: doc.baselineMedian,
	baseline_sigma: doc.baselineSigma,
	threshold_value: doc.thresholdValue,
	last_observed_value: doc.lastObservedValue,
	last_sample_count: doc.lastSampleCount,
	first_triggered_at: doc.firstTriggeredAt,
	last_triggered_at: doc.lastTriggeredAt,
	resolved_at: doc.resolvedAt,
	resolve_reason: doc.resolveReason,
	triage_status: doc.triageStatus,
	fingerprints: Arr.map(doc.fingerprints, (fp) => ({
		fingerprint_hash: fp.fingerprintHash,
		error_issue_id: fp.errorIssueId,
		opened_value: fp.openedValue,
		last_value: fp.lastValue,
		severity: fp.severity,
		attached_at: fp.attachedAt,
		resolved_at: fp.resolvedAt,
	})),
	reopen_count: doc.reopenCount,
	last_reopened_at: doc.lastReopenedAt,
})

const toV2Timeseries = (r: AnomalyIncidentTimeseriesResponse): V2AnomalyIncidentTimeseries => ({
	object: "anomaly_incident.timeseries",
	signal_type: r.signalType,
	unit: r.unit,
	bucket_seconds: r.bucketSeconds,
	buckets: Arr.map(r.buckets, (b) => ({ bucket: b.bucket, value: b.value, sample_count: b.sampleCount })),
	baseline_median: r.baselineMedian,
	threshold_value: r.thresholdValue,
})

const toV2Settings = (s: AnomalyDetectorSettingsDocument): V2AnomalySettings => ({
	object: "anomaly_settings",
	enabled: s.enabled,
	sensitivity: s.sensitivity,
	muted_signals: s.mutedSignals,
	included_environments: s.includedEnvironments,
	updated_at: s.updatedAt,
	updated_by: s.updatedBy,
})

export const HttpV2AnomaliesLive = HttpApiBuilder.group(MapleApiV2, "anomalies", (handlers) =>
	Effect.gen(function* () {
		const anomalies = yield* AnomalyDetectionService
		const errors = yield* ErrorsService
		const actors = yield* ErrorActorsService

		/** Best-effort issue-timeline audit entry; the link itself already committed. */
		const recordLinkEvent = (
			orgId: OrgId,
			actorId: ActorId,
			issueId: ErrorIssueId,
			action: "linked" | "unlinked",
			incident: AnomalyIncidentDocument,
		) =>
			errors
				.recordAnomalyLinkEvent(orgId, issueId, actorId, {
					action,
					incidentId: incident.id,
					signalType: incident.signalType,
					serviceName: incident.serviceName,
					deploymentEnv: incident.deploymentEnv,
				})
				.pipe(
					Effect.tapError((error) =>
						Effect.logWarning("Failed to record anomaly link event").pipe(
							Effect.annotateLogs({ issueId, action, errorTag: error._tag }),
						),
					),
					Effect.ignore,
				)

		return handlers
			.handle("listIncidents", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
						anomalies
							.listIncidents(tenant.orgId, {
								...Option.match(Option.fromUndefinedOr(query.status), {
									onNone: () => undefined,
									onSome: (status) => ({ status }),
								}),
								...Option.match(Option.fromUndefinedOr(query.signal_type), {
									onNone: () => undefined,
									onSome: (signal_type) => ({ signalType: signal_type }),
								}),
								...Option.match(Option.fromUndefinedOr(query.service_name), {
									onNone: () => undefined,
									onSome: (service_name) => ({ service: service_name }),
								}),
								...Option.match(Option.fromUndefinedOr(query.deployment_env), {
									onNone: () => undefined,
									onSome: (deployment_env) => ({
										deploymentEnv: deployment_env,
									}),
								}),
								...Option.match(Option.fromUndefinedOr(query.error_issue_id), {
									onNone: () => undefined,
									onSome: (error_issue_id) => ({
										errorIssueId: error_issue_id,
									}),
								}),
								...Option.match(Option.fromUndefinedOr(query.start_time), {
									onNone: () => undefined,
									onSome: (start_time) => ({ startTime: start_time }),
								}),
								...Option.match(Option.fromUndefinedOr(query.end_time), {
									onNone: () => undefined,
									onSome: (end_time) => ({ endTime: end_time }),
								}),
								limit,
								offset,
							})
							.pipe(Effect.map((response) => Arr.map(response.incidents, toV2Incident))),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("serviceCounts", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const rows = yield* anomalies.countIncidentsByService(
						tenant.orgId,
						query.status !== undefined ? { status: query.status } : {},
					)

					return {
						object: "list" as const,
						data: Arr.map(rows, (row) => ({
							object: "anomaly_service_count" as const,
							service_name: row.serviceName,
							deployment_env: row.deploymentEnv,
							signal_type: row.signalType,
							severity: row.severity,
							incident_count: row.incidentCount,
							last_triggered_at: timestamp(row.lastTriggeredAt),
						})),
						has_more: false,
						next_cursor: null,
					}
				}),
			)
			.handle("getIncident", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const incident = yield* anomalies.getIncident(tenant.orgId, params.id)

					return toV2Incident(incident)
				}),
			)
			.handle("getIncidentTimeseries", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* anomalies.getIncidentTimeseries(tenant, params.id, {
						...Option.match(Option.fromUndefinedOr(query.start_time), {
							onNone: () => undefined,
							onSome: (start_time) => ({ startTime: start_time }),
						}),
						...Option.match(Option.fromUndefinedOr(query.end_time), {
							onNone: () => undefined,
							onSome: (end_time) => ({ endTime: end_time }),
						}),
					})

					return toV2Timeseries(response)
				}),
			)
			.handle("resolveIncident", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const incident = yield* anomalies.resolveIncidentManually(tenant.orgId, params.id)
					yield* recordHttpAudit("anomaly_incident.resolved", {
						resourceId: incident.id,
						metadata: {
							signal_type: incident.signalType,
							service_name: incident.serviceName,
						},
					})

					return toV2Incident(incident)
				}),
			)
			.handle("setIncidentIssue", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)

					const { incident, previousIssueId } = yield* anomalies.setIncidentIssue(
						tenant.orgId,
						params.id,
						payload.issue_id,
					)

					if (previousIssueId !== null && previousIssueId !== payload.issue_id) {
						yield* recordLinkEvent(tenant.orgId, actor.id, previousIssueId, "unlinked", incident)
					}
					if (payload.issue_id !== null && payload.issue_id !== previousIssueId) {
						yield* recordLinkEvent(tenant.orgId, actor.id, payload.issue_id, "linked", incident)
					}
					return toV2Incident(incident)
				}),
			)
			.handle("getSettings", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const settings = yield* anomalies.getSettings(tenant.orgId)

					return toV2Settings(settings)
				}),
			)
			.handle("updateSettings", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Policy.check(
						tenant.permissions,
						"anomalies:configure",
						(denial) =>
							new AnomalyForbiddenError({
								message: denial.message,
							}),
					)
					const settings = yield* anomalies.updateSettings(
						tenant.orgId,
						tenant.userId,
						new AnomalyDetectorSettingsUpdateRequest(toCamelKeys(payload)),
					)

					yield* recordHttpAudit("anomaly_settings.updated", {
						metadata: { enabled: settings.enabled, sensitivity: settings.sensitivity },
					})

					return toV2Settings(settings)
				}),
			)
	}),
)
