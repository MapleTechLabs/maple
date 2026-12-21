import { Database } from "@maple/backend-platform/DatabaseLive"
import { type ActorId, type OrgId, type WorkflowState } from "@maple/domain/http"
import { type ErrorIssueRow } from "@maple/db/tables"
import { Context, Effect } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { NotificationDispatcher } from "@maple/backend-notifications/NotificationDispatcher"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { ERROR_ISSUE_SIGNAL_DISPLAY, makeErrorNotificationOutbox } from "./error-notification-outbox"

const make = Effect.gen(function* () {
	const database = yield* Database
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorsService")
	const policies = yield* ErrorPolicyService
	const loadPolicyRow = policies.loadNotificationPolicyRow
	const parsePolicyDestinations = policies.parseNotificationDestinationIds
	const env = yield* Env
	const dispatcher = yield* NotificationDispatcher
	const issueLinkUrl = (issueId: string) =>
		`${env.MAPLE_APP_BASE_URL}/errors/issues/${encodeURIComponent(issueId)}`

	const maybeNotifyTransition = Effect.fn("ErrorsService.maybeNotifyTransition")(function* (
		orgId: OrgId,
		actorId: ActorId | null,
		row: ErrorIssueRow,
		fromState: WorkflowState,
	) {
		const policyRow = yield* loadPolicyRow(orgId)
		if (!policyRow || !policyRow.enabled) return
		const toState = row.workflowState
		if (toState === fromState) return
		const destinationIds = parsePolicyDestinations(policyRow.destinationIdsJson)
		if (destinationIds.length === 0) return

		const shouldNotify =
			(toState === "in_review" && policyRow.notifyOnTransitionInReview) ||
			(toState === "done" && policyRow.notifyOnTransitionDone)
		if (!shouldNotify) return

		yield* dispatcher
			.dispatch(orgId, destinationIds, {
				deliveryKey: `err:${orgId}:${row.id}:transition:${toState}:${row.updatedAt}`,
				ruleId: row.id,
				ruleName: `${row.exceptionType} in ${row.serviceName}`,
				groupKey: row.serviceName,
				signalType: "error_rate",
				signalDisplay: ERROR_ISSUE_SIGNAL_DISPLAY,
				severity: policyRow.severity,
				comparator: "gte",
				threshold: policyRow.minOccurrenceCount,
				eventType: toState === "done" ? "resolve" : "trigger",
				incidentId: row.id,
				incidentStatus: toState === "done" ? "resolved" : "open",
				dedupeKey: `error:${orgId}:${row.id}`,
				windowMinutes: 2,
				value: row.occurrenceCount,
				sampleCount: row.occurrenceCount,
				linkUrl: issueLinkUrl(row.id),
				occurredAtMs: row.updatedAt,
			})
			.pipe(Effect.asVoid)
	})

	const maybeNotifyClaim = Effect.fn("ErrorsService.maybeNotifyClaim")(function* (
		orgId: OrgId,
		actorId: ActorId,
		row: ErrorIssueRow,
	) {
		const policyRow = yield* loadPolicyRow(orgId)
		if (!policyRow || !policyRow.enabled) return
		if (!policyRow.notifyOnClaim) return
		const destinationIds = parsePolicyDestinations(policyRow.destinationIdsJson)
		if (destinationIds.length === 0) return

		yield* dispatcher
			.dispatch(orgId, destinationIds, {
				deliveryKey: `err:${orgId}:${row.id}:claim:${row.claimedAt ?? row.updatedAt}`,
				ruleId: row.id,
				ruleName: `${row.exceptionType} in ${row.serviceName}`,
				groupKey: row.serviceName,
				signalType: "error_rate",
				signalDisplay: ERROR_ISSUE_SIGNAL_DISPLAY,
				severity: policyRow.severity,
				comparator: "gte",
				threshold: policyRow.minOccurrenceCount,
				eventType: "trigger",
				incidentId: row.id,
				incidentStatus: "open",
				dedupeKey: `error:${orgId}:${row.id}:claim`,
				windowMinutes: 2,
				value: row.occurrenceCount,
				sampleCount: row.occurrenceCount,
				linkUrl: issueLinkUrl(row.id),
				occurredAtMs: row.claimedAt ?? row.updatedAt,
			})
			.pipe(Effect.asVoid)
	})

	const processNotificationOutbox = makeErrorNotificationOutbox(dbExecute, dispatcher, issueLinkUrl)

	return { maybeNotifyClaim, maybeNotifyTransition, processNotificationOutbox }
})

export class ErrorIssueNotifications extends Context.Service<ErrorIssueNotifications>()(
	"@maple/backend/services/ErrorIssueNotifications",
	{ make },
) {}
