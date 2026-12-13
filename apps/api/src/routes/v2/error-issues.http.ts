import { HttpApiBuilder } from "effect/http-api"
import type {
	ActorDocument,
	ErrorIncidentDocument,
	ErrorIssueDetailResponse,
	ErrorIssueDocument,
	IssueListCursorFields,
	IssueSeverityListCursorFields,
} from "@maple/domain/http"
import { CurrentTenant, IssueListCursor, IssueSeverityListCursor } from "@maple/domain/http"
import type {
	V2ErrorIncident,
	V2ErrorIssue,
	V2ErrorIssueActor,
	V2ErrorIssueDetail,
} from "@maple/domain/http/v2"
import {
	MapleApiV2,
	V2CursorInvalid,
	V2CursorSortMismatch,
	V2ErrorIssueLeaseConflict,
	V2ErrorIssueTransitionConflict,
	V2ParameterInvalid,
} from "@maple/domain/http/v2"
import type {
	ErrorIssueLeaseConflictError,
	ErrorIssueTransitionError,
	ErrorValidationError,
} from "@maple/domain/http"
import { Number as Num, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend/services/errors/ErrorIssueReadModelsService"
import { ErrorIssueMergeService } from "@maple/backend/services/errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend/services/errors/ErrorIssueWorkflowService"
import { ErrorsService } from "@maple/backend/services/errors/ErrorsService"

const toV2Actor = (actor: ActorDocument): V2ErrorIssueActor => ({
	id: actor.id,
	type: actor.type,
	user_id: actor.userId,
	agent_name: actor.agentName,
	model: actor.model,
	capabilities: actor.capabilities,
	last_active_at: actor.lastActiveAt,
})

export const toV2Issue = (issue: ErrorIssueDocument): V2ErrorIssue => ({
	id: issue.id,
	object: "error_issue",
	kind: issue.kind,
	fingerprint_hash: issue.fingerprintHash,
	fingerprint_hashes: issue.fingerprintHashes,
	service_name: issue.serviceName,
	exception_type: issue.exceptionType,
	exception_message: issue.exceptionMessage,
	error_label: issue.errorLabel,
	top_frame: issue.topFrame,
	workflow_state: issue.workflowState,
	priority: issue.priority,
	severity: issue.severity,
	severity_source: issue.severitySource,
	source_ref: issue.sourceRef,
	assigned_actor: issue.assignedActor === null ? null : toV2Actor(issue.assignedActor),
	lease_holder: issue.leaseHolder === null ? null : toV2Actor(issue.leaseHolder),
	lease_expires_at: issue.leaseExpiresAt,
	claimed_at: issue.claimedAt,
	notes: issue.notes,
	first_seen_at: issue.firstSeenAt,
	last_seen_at: issue.lastSeenAt,
	occurrence_count: issue.occurrenceCount,
	resolved_at: issue.resolvedAt,
	last_resolved_at: issue.lastResolvedAt,
	last_regressed_at: issue.lastRegressedAt,
	regression_count: issue.regressionCount,
	resolved_versions: issue.resolvedVersions,
	snooze_until: issue.snoozeUntil,
	archived_at: issue.archivedAt,
	merged_into_issue_id: issue.mergedIntoIssueId,
	has_open_incident: issue.hasOpenIncident,
	comment_count: issue.commentCount,
	open_pull_request_count: issue.openPullRequestCount,
	merged_pull_request_count: issue.mergedPullRequestCount,
})

const toV2Incident = (incident: ErrorIncidentDocument): V2ErrorIncident => ({
	id: incident.id,
	object: "error_incident",
	issue_id: incident.issueId,
	status: incident.status,
	reason: incident.reason,
	first_triggered_at: incident.firstTriggeredAt,
	last_triggered_at: incident.lastTriggeredAt,
	resolved_at: incident.resolvedAt,
	occurrence_count: incident.occurrenceCount,
})

export const toV2IssueDetail = (detail: ErrorIssueDetailResponse): V2ErrorIssueDetail => ({
	...toV2Issue(detail.issue),
	timeseries: Arr.map(detail.timeseries, (point) => ({
		bucket: point.bucket,
		count: point.count,
	})),
	sample_traces: Arr.map(detail.sampleTraces, (trace) => ({
		trace_id: Option.getOrNull(trace.traceId),
		span_id: Option.getOrNull(trace.spanId),
		service_name: trace.serviceName,
		timestamp: trace.timestamp,
		exception_message: trace.exceptionMessage,
		duration_micros: trace.durationMicros,
		deployment_environment: trace.deploymentEnv === "" ? null : trace.deploymentEnv,
		service_version: trace.serviceVersion === "" ? null : trace.serviceVersion,
		user_id: trace.userId === "" ? null : trace.userId,
	})),
	incidents: Arr.map(detail.incidents, toV2Incident),
	environments: Arr.map(detail.environments, (env) => ({ name: env.name, count: env.count })),
	latest_stacktrace: detail.latestStacktrace,
	latest_stack: detail.latestStack,
})

const decodeCursor = (
	cursor: string | undefined,
	sort: "last_seen" | "severity",
): Effect.Effect<
	IssueListCursorFields | IssueSeverityListCursorFields | undefined,
	ReturnType<typeof V2CursorInvalid.make> | ReturnType<typeof V2CursorSortMismatch.make>
> => {
	if (cursor === undefined) return Effect.undefined
	if (sort === "severity") {
		if (!Str.startsWith("sev_")(cursor)) {
			return Effect.fail(V2CursorSortMismatch.make(undefined, { param: "cursor" }))
		}
		return Schema.decodeEffect(IssueSeverityListCursor)(Str.slice(4)(cursor)).pipe(
			Effect.mapError(() => V2CursorInvalid.make(undefined, { param: "cursor" })),
		)
	}
	if (Str.startsWith("sev_")(cursor)) {
		return Effect.fail(V2CursorSortMismatch.make(undefined, { param: "cursor" }))
	}
	return Schema.decodeEffect(IssueListCursor)(cursor).pipe(
		Effect.mapError(() => V2CursorInvalid.make(undefined, { param: "cursor" })),
	)
}

/**
 * `fingerprint_hash=1,2,3` -> `["1","2","3"]`, or `undefined` when the caller
 * did not filter. A param that is present but yields nothing stays an empty
 * array so it matches no issues, rather than silently widening to everything.
 */
function parseFingerprintHashes(raw: string | undefined): ReadonlyArray<string> | undefined {
	if (raw === undefined) return undefined
	return Arr.filter(
		Arr.map(Str.split(",")(raw), (hash) => Str.trim(hash)),
		(hash) => hash.length > 0,
	)
}

/** Workflow conflicts keep their domain message but take the v2 envelope. */
const transitionConflict = (error: ErrorIssueTransitionError) =>
	Effect.fail(V2ErrorIssueTransitionConflict.make(error.message))
const leaseConflict = (error: ErrorIssueLeaseConflictError) =>
	Effect.fail(V2ErrorIssueLeaseConflict.make(error.message))
const validationFailed = (error: ErrorValidationError) =>
	Effect.fail(V2ParameterInvalid.make(Arr.join([error.message, ...error.details], " ")))

export const HttpV2ErrorIssuesLive = HttpApiBuilder.group(MapleApiV2, "errorIssues", (handlers) =>
	Effect.gen(function* () {
		const readModels = yield* ErrorIssueReadModelsService
		const errors = yield* ErrorsService
		const workflow = yield* ErrorIssueWorkflowService
		const actors = yield* ErrorActorsService
		const merges = yield* ErrorIssueMergeService

		// Actions run as the signed-in user's actor, the same one the dashboard uses.
		const callerActor = Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
			return { orgId: tenant.orgId, actorId: actor.id }
		})

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const sort = query.sort ?? "last_seen"
					const cursor = yield* decodeCursor(query.cursor, sort)
					const response = yield* readModels.listIssues(tenant.orgId, {
						...(query.workflow_state === undefined
							? undefined
							: { workflowState: query.workflow_state }),
						...(query.severity === undefined ? undefined : { severity: query.severity }),
						kind: query.kind,
						service: query.service_name,
						fingerprintHashes: parseFingerprintHashes(query.fingerprint_hash),
						deploymentEnv: query.deployment_environment,
						startTime: query.start_time,
						endTime: query.end_time,
						introducedAfter: query.introduced_after,
						actionable: query.actionable === "true",
						stateGroup: query.state,
						search:
							(query.search === undefined ? undefined : Str.trim(query.search)) || undefined,
						includeArchived: query.include_archived === "true",
						sort,
						limit: query.limit ?? 20,
						...(cursor === undefined ? undefined : { cursor }),
					})

					return {
						object: "list" as const,
						data: Arr.map(response.issues, toV2Issue),
						has_more: response.nextCursor !== undefined,
						next_cursor: response.nextCursor ?? null,
					}
				}),
			)
			.handle("serviceCounts", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const counts = yield* readModels.countOpenIssuesByService(tenant.orgId)

					return {
						object: "list" as const,
						data: Arr.map(counts, (row) => ({
							service_name: row.serviceName,
							open_count: row.openCount,
						})),
						has_more: false,
						next_cursor: null,
					}
				}),
			)
			.handle("retrieve", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const detail = yield* readModels.getIssue(tenant.orgId, params.id, {
						...(query.start_time === undefined ? undefined : { startTime: query.start_time }),
						...(query.end_time === undefined ? undefined : { endTime: query.end_time }),
						...(query.bucket_seconds === undefined
							? undefined
							: { bucketSeconds: query.bucket_seconds }),
						...(query.sample_limit === undefined
							? undefined
							: { sampleLimit: query.sample_limit }),
					})

					return toV2IssueDetail(detail)
				}),
			)
			.handle("transition", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const issue = yield* errors.transitionIssue(orgId, actorId, params.id, payload.to_state, {
						...(payload.note === undefined ? undefined : { note: payload.note }),
						...(payload.snooze_until === undefined
							? undefined
							: { snoozeUntil: payload.snooze_until }),
						...(payload.expected_state === undefined
							? undefined
							: { expectedState: payload.expected_state }),
					})
					return toV2Issue(issue)
				}).pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueTransitionError": transitionConflict,
						"@maple/http/errors/ErrorValidationError": validationFailed,
					}),
					Effect.withSpan("HttpV2ErrorIssues.transition"),
				),
			)
			.handle("claim", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const leaseMs =
						payload.lease_duration_seconds === undefined
							? undefined
							: Num.multiply(payload.lease_duration_seconds, 1000)
					const issue = yield* errors.claimIssue(orgId, actorId, params.id, leaseMs)
					return toV2Issue(issue)
				}).pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueTransitionError": transitionConflict,
						"@maple/http/errors/ErrorIssueLeaseConflictError": leaseConflict,
					}),
					Effect.withSpan("HttpV2ErrorIssues.claim"),
				),
			)
			.handle("release", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const issue = yield* workflow.releaseIssue(orgId, actorId, params.id, {
						...(payload.transition_to === undefined
							? undefined
							: { transitionTo: payload.transition_to }),
						...(payload.note === undefined ? undefined : { note: payload.note }),
					})
					return toV2Issue(issue)
				}).pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueTransitionError": transitionConflict,
						"@maple/http/errors/ErrorIssueLeaseConflictError": leaseConflict,
					}),
					Effect.withSpan("HttpV2ErrorIssues.release"),
				),
			)
			.handle("merge", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const issue = yield* merges.mergeIssues(
						orgId,
						actorId,
						params.id,
						payload.source_issue_ids,
					)
					return toV2Issue(issue)
				}).pipe(
					Effect.catchTags({ "@maple/http/errors/ErrorValidationError": validationFailed }),
					Effect.withSpan("HttpV2ErrorIssues.merge"),
				),
			)
			.handle("unmerge", ({ params }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const issue = yield* merges.unmergeIssue(orgId, actorId, params.id)
					return toV2Issue(issue)
				}).pipe(
					Effect.catchTags({ "@maple/http/errors/ErrorValidationError": validationFailed }),
					Effect.withSpan("HttpV2ErrorIssues.unmerge"),
				),
			)
			.handle("setSeverity", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const issue = yield* workflow.setSeverity(
						orgId,
						actorId,
						params.id,
						payload.severity ?? null,
						{
							...(payload.note === undefined ? undefined : { note: payload.note }),
							source: "manual",
						},
					)
					return toV2Issue(issue)
				}).pipe(Effect.withSpan("HttpV2ErrorIssues.setSeverity")),
			)
	}),
)
