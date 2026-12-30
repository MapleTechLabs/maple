import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIncidents,
	ErrorIssues,
	ErrorNotificationDeliveries,
	type ErrorIncidentRow,
	type ErrorNotificationDeliveryRow,
} from "@maple/db/tables"
import { ErrorIncidentId, type OrgId } from "@maple/domain/http"
import { Clock, Effect, Option, Schema, Number as Num } from "effect"
import type {
	NotificationDispatcher,
	NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import type { makeErrorDatabaseExecute } from "./error-persistence"
import {
	deliveryKeyForErrorNotification,
	formatErrorNotificationDedupeKey,
	formatErrorNotificationGroupKey,
	formatErrorNotificationTitle,
} from "./error-notification-routing"

const ErrorNotificationOutboxPayload = Schema.Struct({
	kind: Schema.Literals(["open", "resolve"]),
	issueId: Schema.String,
	incidentId: ErrorIncidentId,
	serviceName: Schema.String,
	exceptionType: Schema.String,
	deploymentEnv: Schema.optionalKey(Schema.NullOr(Schema.String)),
	severity: Schema.Literals(["warning", "critical"]),
	threshold: Schema.Number,
	count: Schema.Number,
})
type ErrorNotificationOutboxPayload = typeof ErrorNotificationOutboxPayload.Type
const decodeErrorNotificationOutboxPayload = Schema.decodeUnknownOption(ErrorNotificationOutboxPayload)
const NOTIFICATION_CLAIM_TTL_MS = 30_000
const NOTIFICATION_OUTBOX_BATCH_SIZE = 100
const NOTIFICATION_MAX_ATTEMPTS = 5
export const ERROR_ISSUE_SIGNAL_DISPLAY = { label: "Error occurrences", unit: "count" } as const

export const makeErrorNotificationOutbox = (
	dbExecute: ReturnType<typeof makeErrorDatabaseExecute>,
	dispatcher: Pick<NotificationDispatcher["Service"], "dispatch">,
	issueLinkUrl: (issueId: string) => string,
) => {
	const notificationWorkerId = `errors-${randomUUID()}`
	const claimableNotificationWhere = (
		$: PG.ColumnAccessor<typeof ErrorNotificationDeliveries.columns>,
		currentTime: number,
	) =>
		PG.or(
			PG.and($.status.eq("queued"), $.scheduledAt.lte(currentTime)),
			PG.and(
				$.status.eq("processing"),
				$.claimExpiresAt.isNotNull(),
				$.claimExpiresAt.lte(currentTime),
			),
		)

	// `claimedBy` is per instance, so two drains in one instance share it. The
	// attempt count is bumped by every claim, which makes it this claim's fence.
	const ownsNotificationClaim = (
		$: PG.ColumnAccessor<typeof ErrorNotificationDeliveries.columns>,
		claimed: { readonly id: ErrorNotificationDeliveryRow["id"]; readonly attemptCount: number },
	) => [
		$.id.eq(claimed.id),
		$.status.eq("processing"),
		$.claimedBy.eq(notificationWorkerId),
		$.attemptCount.eq(claimed.attemptCount),
	]

	const notificationRequest = (
		row: ErrorNotificationDeliveryRow,
		payload: ErrorNotificationOutboxPayload,
	): NotificationRequest => ({
		deliveryKey: row.deliveryKey,
		ruleId: payload.issueId,
		ruleName: formatErrorNotificationTitle({
			exceptionType: payload.exceptionType,
			serviceName: payload.serviceName,
			deploymentEnv: payload.deploymentEnv,
		}),
		groupKey: formatErrorNotificationGroupKey({
			serviceName: payload.serviceName,
			deploymentEnv: payload.deploymentEnv,
		}),
		signalType: "error_rate",
		signalDisplay: ERROR_ISSUE_SIGNAL_DISPLAY,
		severity: payload.severity,
		comparator: "gte",
		threshold: payload.threshold,
		eventType: payload.kind === "open" ? "trigger" : "resolve",
		incidentId: payload.incidentId,
		incidentStatus: payload.kind === "open" ? "open" : "resolved",
		dedupeKey: formatErrorNotificationDedupeKey({
			orgId: row.orgId,
			issueId: payload.issueId,
			deploymentEnv: payload.deploymentEnv,
		}),
		windowMinutes: 1,
		value: payload.count,
		sampleCount: payload.count,
		linkUrl: issueLinkUrl(payload.issueId),
		// When the row was queued, so a retry or reclaim sends the same body under the same key.
		occurredAtMs: row.createdAt,
	})

	/** Whether the page this resolve closes is being sent right now, so the resolve could overtake it. */
	const isPageInFlight = Effect.fnUntraced(function* (row: ErrorNotificationDeliveryRow, now: number) {
		const payload = Option.getOrUndefined(decodeErrorNotificationOutboxPayload(row.payloadJson))
		if (payload === undefined || payload.kind !== "resolve") return false
		const inFlight = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorNotificationDeliveries)
					.select("id")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.destinationId.eq(row.destinationId),
						$.deliveryKey.eq(
							deliveryKeyForErrorNotification(
								row.orgId,
								payload.incidentId,
								"open",
								payload.deploymentEnv ?? null,
							),
						),
						$.status.eq("processing"),
						$.claimExpiresAt.gt(now),
					])
					.limit(1),
			),
		)
		return inFlight.length > 0
	})

	/**
	 * Merging closes an incident whose bug may still be firing, and an issue that already paged
	 * will not page again for it: the queued page is then the only notice there is.
	 */
	const isClosedByMerge = Effect.fnUntraced(function* (
		orgId: OrgId,
		{ issueId, resolvedAt }: Pick<ErrorIncidentRow, "issueId" | "resolvedAt">,
	) {
		if (resolvedAt === null) return false
		const merged = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select("id")
					.where(($) => [
						$.orgId.eq(orgId),
						$.id.eq(issueId),
						$.mergedIntoIssueId.isNotNull(),
						// A merge stamps both with one time: an incident closed before it stays closed.
						$.archivedAt.eq(resolvedAt),
					]),
			),
		)
		return merged.length > 0
	})

	/**
	 * Drain a bounded batch from the error notification outbox. Delivery is
	 * at-least-once: a worker dying after the remote provider accepts a message
	 * but before the success update may retry it, so the stable deliveryKey is
	 * preserved for provider/consumer deduplication.
	 */
	const processNotificationOutbox = Effect.fn("ErrorsService.processNotificationOutbox")(function* () {
		const currentTime = yield* Clock.currentTimeMillis
		const due = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorNotificationDeliveries)
					.select()
					.where(($) => [claimableNotificationWhere($, currentTime)])
					.orderBy(["scheduledAt", "asc"])
					.limit(NOTIFICATION_OUTBOX_BATCH_SIZE),
			),
		)

		yield* Effect.forEach(
			due,
			(row) =>
				Effect.gen(function* () {
					// Read per row, not once per drain: a drain runs up to 100 rows at
					// 15s each, and a lease dated from its start would be born expired,
					// so an overlapping tick could claim the row again and re-send it.
					const claimTime = yield* Clock.currentTimeMillis
					// Left queued: the next drain sends it, or the page's worker cancels it.
					if (yield* isPageInFlight(row, claimTime)) return
					const claimedRows = yield* dbExecute((db) =>
						db.run(
							PG.update(ErrorNotificationDeliveries)
								.set(($) => ({
									status: "processing",
									attemptCount: $.attemptCount.add(1),
									claimedAt: claimTime,
									claimExpiresAt: Num.sum(claimTime, NOTIFICATION_CLAIM_TTL_MS),
									claimedBy: notificationWorkerId,
									updatedAt: claimTime,
								}))
								.where(($) => [$.id.eq(row.id), claimableNotificationWhere($, claimTime)])
								.returning(),
						),
					)
					const claimed = claimedRows[0]
					if (claimed === undefined) return

					const payloadOption = decodeErrorNotificationOutboxPayload(claimed.payloadJson)
					if (Option.isNone(payloadOption)) {
						yield* dbExecute((db) =>
							db.run(
								PG.update(ErrorNotificationDeliveries)
									.set({
										status: "failed",
										attemptedAt: claimTime,
										errorMessage: "Stored error notification payload is invalid",
										claimedAt: null,
										claimExpiresAt: null,
										claimedBy: null,
										updatedAt: claimTime,
									})
									.where(($) => ownsNotificationClaim($, claimed)),
							),
						)
						return
					}

					// A page that waited behind a retry must not reopen what has closed since.
					if (payloadOption.value.kind === "open") {
						const { incidentId, deploymentEnv } = payloadOption.value
						const [incident] = yield* dbExecute((db) =>
							db.run(
								PG.from(ErrorIncidents)
									.select("status", "issueId", "resolvedAt")
									.where(($) => [$.orgId.eq(claimed.orgId), $.id.eq(incidentId)]),
							),
						)
						if (
							incident !== undefined &&
							incident.status !== "open" &&
							!(yield* isClosedByMerge(claimed.orgId, incident))
						) {
							yield* dbExecute((db) =>
								db.transaction(
									Effect.gen(function* () {
										const silenced = yield* db.run(
											PG.update(ErrorNotificationDeliveries)
												.set({
													status: "silenced",
													errorMessage: "The incident closed before this was sent",
													claimedAt: null,
													claimExpiresAt: null,
													claimedBy: null,
													updatedAt: claimTime,
												})
												.where(($) => ownsNotificationClaim($, claimed))
												.returning("id"),
										)
										// Closed between the first claim and this read: nobody was paged, so nobody is
										// owed the resolve that closing queued on seeing the claim. A claim lost to
										// another drain says nothing: that one may have sent the page.
										if (silenced.length === 0 || claimed.attemptCount !== 1) return
										yield* db.run(
											PG.update(ErrorNotificationDeliveries)
												.set({
													status: "silenced",
													errorMessage: "The page it resolves was never sent",
													updatedAt: claimTime,
												})
												.where(($) => [
													$.orgId.eq(claimed.orgId),
													$.destinationId.eq(claimed.destinationId),
													$.deliveryKey.eq(
														deliveryKeyForErrorNotification(
															claimed.orgId,
															incidentId,
															"resolve",
															deploymentEnv ?? null,
														),
													),
													$.status.eq("queued"),
												]),
										)
									}),
								),
							)
							return
						}
					}

					const result = yield* dispatcher.dispatch(
						claimed.orgId,
						[claimed.destinationId],
						notificationRequest(claimed, payloadOption.value),
					)
					const destination = result.destinations?.[0]
					const delivered = destination?.status === "delivered" || result.delivered > 0
					const retryable = destination == null || destination.status === "failed"
					const exhausted = claimed.attemptCount >= NOTIFICATION_MAX_ATTEMPTS
					const retryDelayMs = Num.min(
						Num.multiply(30_000, 2 ** Num.decrement(claimed.attemptCount)),
						Num.multiply(15, 60_000),
					)
					const finishedAt = yield* Clock.currentTimeMillis

					const finished = yield* dbExecute((db) =>
						db.run(
							PG.update(ErrorNotificationDeliveries)
								.set(
									delivered
										? {
												status: destination?.skipped === true ? "skipped" : "success",
												attemptedAt: finishedAt,
												errorMessage: null,
												claimedAt: null,
												claimExpiresAt: null,
												claimedBy: null,
												updatedAt: finishedAt,
											}
										: retryable && !exhausted
											? {
													status: "queued",
													scheduledAt: Num.sum(finishedAt, retryDelayMs),
													attemptedAt: finishedAt,
													errorMessage:
														destination?.error ?? "Notification delivery failed",
													claimedAt: null,
													claimExpiresAt: null,
													claimedBy: null,
													updatedAt: finishedAt,
												}
											: {
													status: "failed",
													// A destination that is off or gone was never sent to, and is owed
													// no all-clear: `planResolves` reads this count.
													attemptCount: retryable
														? claimed.attemptCount
														: Num.decrement(claimed.attemptCount),
													attemptedAt: finishedAt,
													errorMessage:
														destination?.error ??
														destination?.status ??
														"Notification delivery failed",
													claimedAt: null,
													claimExpiresAt: null,
													claimedBy: null,
													updatedAt: finishedAt,
												},
								)
								.where(($) => ownsNotificationClaim($, claimed))
								.returning("id"),
						),
					)
					if (finished.length === 0) {
						yield* Effect.logInfo("Skipped a delivery finish another claim beat").pipe(
							Effect.annotateLogs({
								deliveryId: claimed.id,
								attemptCount: claimed.attemptCount,
								delivered,
							}),
						)
					}
				}),
			{ concurrency: 5 },
		)
	})

	return processNotificationOutbox
}
