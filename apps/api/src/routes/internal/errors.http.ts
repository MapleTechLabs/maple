import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, ErrorForbiddenError, MapleInternalApi } from "@maple/domain/http"
import { Number as Num, Effect, Option } from "effect"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { ErrorGroupingService } from "@maple/backend-errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "@maple/backend-errors/ErrorIssueMergeService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { IssueFixVerificationService } from "@maple/backend-errors/IssueFixVerificationService"
import * as Policy from "@maple/domain/policy"

export const HttpErrorsLive = HttpApiBuilder.group(MapleInternalApi, "errors", (handlers) =>
	Effect.gen(function* () {
		const actors = yield* ErrorActorsService
		const workflow = yield* ErrorIssueWorkflowService
		const merges = yield* ErrorIssueMergeService
		const policies = yield* ErrorPolicyService
		const errors = yield* ErrorsService
		const verification = yield* IssueFixVerificationService
		const readModels = yield* ErrorIssueReadModelsService
		const grouping = yield* ErrorGroupingService

		return handlers
			.handle("transitionIssue", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
						"maple.errors.to_state": payload.toState,
					})
					return yield* errors.transitionIssue(
						tenant.orgId,
						actor.id,
						params.issueId,
						payload.toState,
						{
							...Option.match(Option.fromUndefinedOr(payload.note), {
								onNone: () => undefined,
								onSome: (note) => ({ note }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.snoozeUntil), {
								onNone: () => undefined,
								onSome: (snoozeUntil) => ({ snoozeUntil }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.expectedState), {
								onNone: () => undefined,
								onSome: (expectedState) => ({ expectedState }),
							}),
						},
					)
				}).pipe(Effect.withSpan("HttpErrors.transitionIssue")),
			)
			.handle("claimIssue", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					const leaseDurationMs = Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(payload.leaseDurationSeconds),
							(leaseDurationSeconds) => Num.multiply(leaseDurationSeconds, 1000),
						),
					)
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
						"maple.errors.lease_defaulted": leaseDurationMs === undefined,
						...Option.match(Option.fromUndefinedOr(leaseDurationMs), {
							onNone: () => undefined,
							onSome: (leaseDurationMs) => ({ "maple.errors.lease_ms": leaseDurationMs }),
						}),
					})
					return yield* errors.claimIssue(tenant.orgId, actor.id, params.issueId, leaseDurationMs)
				}).pipe(Effect.withSpan("HttpErrors.claimIssue")),
			)
			.handle("heartbeatIssue", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* workflow.heartbeatIssue(tenant.orgId, actor.id, params.issueId)
				}).pipe(Effect.withSpan("HttpErrors.heartbeatIssue")),
			)
			.handle("releaseIssue", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* workflow.releaseIssue(tenant.orgId, actor.id, params.issueId, {
						...Option.match(Option.fromUndefinedOr(payload.transitionTo), {
							onNone: () => undefined,
							onSome: (transitionTo) => ({ transitionTo }),
						}),
						...Option.match(Option.fromUndefinedOr(payload.note), {
							onNone: () => undefined,
							onSome: (note) => ({ note }),
						}),
					})
				}).pipe(Effect.withSpan("HttpErrors.releaseIssue")),
			)
			.handle("commentOnIssue", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* workflow.commentOnIssue(
						tenant.orgId,
						actor.id,
						params.issueId,
						payload.body,
						{
							...Option.match(Option.fromUndefinedOr(payload.visibility), {
								onNone: () => undefined,
								onSome: (visibility) => ({ visibility }),
							}),
							...Option.match(Option.fromUndefinedOr(payload.kind), {
								onNone: () => undefined,
								onSome: (kind) => ({ kind }),
							}),
						},
					)
				}).pipe(Effect.withSpan("HttpErrors.commentOnIssue")),
			)
			.handle("listIssuePullRequests", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					const response = yield* verification.listPullRequests(tenant.orgId, params.issueId)
					yield* Effect.annotateCurrentSpan({ "result.rowCount": response.pullRequests.length })
					return response
				}).pipe(Effect.withSpan("HttpErrors.listIssuePullRequests")),
			)
			.handle("linkIssuePullRequest", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* verification.linkPullRequest(
						tenant.orgId,
						actor.id,
						params.issueId,
						payload.url,
						"user",
					)
				}).pipe(Effect.withSpan("HttpErrors.linkIssuePullRequest")),
			)
			.handle("unlinkIssuePullRequest", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
						"maple.pull_request.id": params.pullRequestId,
					})
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* verification.unlinkPullRequest(
						tenant.orgId,
						actor.id,
						params.issueId,
						params.pullRequestId,
					)
				}).pipe(Effect.withSpan("HttpErrors.unlinkIssuePullRequest")),
			)
			.handle("listIssueVerifications", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					const response = yield* verification.listVerifications(tenant.orgId, params.issueId)
					yield* Effect.annotateCurrentSpan({ "result.rowCount": response.verifications.length })
					return response
				}).pipe(Effect.withSpan("HttpErrors.listIssueVerifications")),
			)
			.handle("setIssueSeverity", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
						"maple.errors.severity": payload.severity ?? "null",
					})
					return yield* workflow.setSeverity(
						tenant.orgId,
						actor.id,
						params.issueId,
						payload.severity,
						{
							...Option.match(Option.fromUndefinedOr(payload.note), {
								onNone: () => undefined,
								onSome: (note) => ({ note }),
							}),
							source: "manual",
						},
					)
				}).pipe(Effect.withSpan("HttpErrors.setIssueSeverity")),
			)
			.handle("mergeIssues", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* merges.mergeIssues(
						tenant.orgId,
						actor.id,
						params.issueId,
						payload.sourceIssueIds,
					)
				}).pipe(Effect.withSpan("HttpErrors.mergeIssues")),
			)
			.handle("unmergeIssue", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					return yield* merges.unmergeIssue(tenant.orgId, actor.id, params.issueId)
				}).pipe(Effect.withSpan("HttpErrors.unmergeIssue")),
			)
			.handle("listIssueEvents", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					const response = yield* workflow.listIssueEvents(tenant.orgId, params.issueId, {
						...Option.match(Option.fromUndefinedOr(query.limit), {
							onNone: () => undefined,
							onSome: (limit) => ({ limit }),
						}),
					})
					yield* Effect.annotateCurrentSpan("result.eventCount", response.events.length)
					return response
				}).pipe(Effect.withSpan("HttpErrors.listIssueEvents")),
			)
			.handle("listIssueAffectedUsers", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					const response = yield* readModels.listIssueAffectedUsers(tenant.orgId, params.issueId, {
						startTime: query.startTime,
						endTime: query.endTime,
					})
					yield* Effect.annotateCurrentSpan({ "result.rowCount": response.users.length })
					return response
				}).pipe(Effect.withSpan("HttpErrors.listIssueAffectedUsers")),
			)
			.handle("getIssueGrouping", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					return yield* grouping.explainIssue(tenant.orgId, params.issueId)
				}).pipe(Effect.withSpan("HttpErrors.getIssueGrouping")),
			)
			.handle("listSimilarIssues", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					return yield* grouping.similarIssues(tenant.orgId, params.issueId)
				}).pipe(Effect.withSpan("HttpErrors.listSimilarIssues")),
			)
			.handle("detachIssueFingerprint", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const actor = yield* actors.ensureUserActor(tenant.orgId, tenant.userId)
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					return yield* merges.detachFingerprint(
						tenant.orgId,
						actor.id,
						params.issueId,
						params.fingerprintHash,
					)
				}).pipe(Effect.withSpan("HttpErrors.detachIssueFingerprint")),
			)
			.handle("getGroupingRules", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* grouping.getRules(tenant.orgId)
				}).pipe(Effect.withSpan("HttpErrors.getGroupingRules")),
			)
			.handle("updateGroupingRules", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					yield* Policy.check(
						tenant.permissions,
						"error_policy:manage",
						(denial) => new ErrorForbiddenError({ message: denial.message }),
					)
					return yield* grouping.updateRules(tenant.orgId, tenant.userId, payload)
				}).pipe(Effect.withSpan("HttpErrors.updateGroupingRules")),
			)
			.handle("getNotificationPolicy", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* policies.getNotificationPolicy(tenant.orgId)
				}).pipe(Effect.withSpan("HttpErrors.getNotificationPolicy")),
			)
			.handle("upsertNotificationPolicy", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* policies.upsertNotificationPolicy(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						payload,
					)
				}).pipe(Effect.withSpan("HttpErrors.upsertNotificationPolicy")),
			)
			.handle("getEscalationPolicy", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* policies.getEscalationPolicy(tenant.orgId)
				}).pipe(Effect.withSpan("HttpErrors.getEscalationPolicy")),
			)
			.handle("upsertEscalationPolicy", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					yield* Policy.check(
						tenant.permissions,
						"error_policy:manage",
						(denial) =>
							new ErrorForbiddenError({
								message: denial.message,
							}),
					)
					return yield* policies.upsertEscalationPolicy(tenant.orgId, tenant.userId, payload)
				}).pipe(Effect.withSpan("HttpErrors.upsertEscalationPolicy")),
			)
			.handle("evaluateEscalationPolicy", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* policies.evaluateEscalationPolicy(tenant.orgId, payload)
				}).pipe(Effect.withSpan("HttpErrors.evaluateEscalationPolicy")),
			)
			.handle("listIssueEscalations", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({
						orgId: tenant.orgId,
						"maple.issue.id": params.issueId,
					})
					return yield* policies.listIssueEscalations(tenant.orgId, params.issueId)
				}).pipe(Effect.withSpan("HttpErrors.listIssueEscalations")),
			)
			.handle("listRecentEscalations", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
					return yield* policies.listRecentEscalations(tenant.orgId, query.limit)
				}).pipe(Effect.withSpan("HttpErrors.listRecentEscalations")),
			)
	}),
)
