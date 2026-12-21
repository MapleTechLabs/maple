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
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { toCamelKeys, toSnakeKeys } from "./wire-keys"

const toV2Actor = (actor: ActorDocument): V2ErrorIssueActor => toSnakeKeys(actor)

export const toV2Issue = (issue: ErrorIssueDocument): V2ErrorIssue => {
	const { txid: _txid, assignedActor, leaseHolder, ...rest } = issue
	return {
		...toSnakeKeys(rest),
		object: "error_issue",
		assigned_actor: assignedActor === null ? null : toV2Actor(assignedActor),
		lease_holder: leaseHolder === null ? null : toV2Actor(leaseHolder),
	}
}

const toV2Incident = (incident: ErrorIncidentDocument): V2ErrorIncident => ({
	object: "error_incident",
	...toSnakeKeys(incident),
	// Keep `reason` within the pre-change closed enum so shipped iOS builds never
	// fail to decode issue details; newer clients read `open_reason` for `reopened`.
	reason: incident.reason === "reopened" ? "first_seen" : incident.reason,
	open_reason: incident.reason,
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
						...Option.match(Option.fromUndefinedOr(query.workflow_state), {
							onNone: () => undefined,
							onSome: (workflow_state) => ({ workflowState: workflow_state }),
						}),
						...Option.match(Option.fromUndefinedOr(query.severity), {
							onNone: () => undefined,
							onSome: (severity) => ({ severity }),
						}),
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
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.search), Str.trim),
							) || undefined,
						includeArchived: query.include_archived === "true",
						sort,
						limit: query.limit ?? 20,
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({ cursor }),
						}),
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
					const detail = yield* readModels.getIssue(tenant.orgId, params.id, toCamelKeys(query))

					return toV2IssueDetail(detail)
				}),
			)
			.handle("transition", ({ params, payload }) =>
				Effect.gen(function* () {
					const { orgId, actorId } = yield* callerActor
					const { to_state, ...options } = payload
					const issue = yield* errors.transitionIssue(
						orgId,
						actorId,
						params.id,
						to_state,
						toCamelKeys(options),
					)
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
					const leaseMs = Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(payload.lease_duration_seconds),
							(lease_duration_seconds) => Num.multiply(lease_duration_seconds, 1000),
						),
					)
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
					const issue = yield* workflow.releaseIssue(
						orgId,
						actorId,
						params.id,
						toCamelKeys(payload),
					)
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
							...Option.match(Option.fromUndefinedOr(payload.note), {
								onNone: () => undefined,
								onSome: (note) => ({ note }),
							}),
							source: "manual",
						},
					)
					return toV2Issue(issue)
				}).pipe(Effect.withSpan("HttpV2ErrorIssues.setSeverity")),
			)
	}),
)
