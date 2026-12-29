import { alertDeliveryRetryDelayMs, canRetryAlertDelivery } from "@maple/alerting-core"
import {
	AlertDeliveryError,
	type AlertDeliveryFailure,
	type AlertPersistenceError,
	type AlertRuleId,
	type AlertRuleStoredConfigInvalidError,
	type AlertValidationError,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	type AlertDeliveryEventRow,
	AlertDestinations,
	type AlertDestinationRow,
	AlertIncidents,
	type AlertIncidentRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Cause,
	Effect,
	Exit,
	Metric,
	Number as Num,
	Option,
	Predicate,
	Random,
	Record,
	Ref,
	Result,
	String as Str,
} from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { queuedDeliveryEventRow } from "@maple/backend-notifications/alert-delivery-rows"
import { deliveredStatus, type DispatchResult } from "@maple/backend-notifications/delivery/context"
import {
	clearDestinationFailureStreakRow,
	recordTerminalDestinationFailureRow,
} from "@maple/backend-notifications/destination-health-rows"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { resolveSignalDisplay } from "@maple/backend-notifications/alert-signal-display"
import {
	isAlertDeliveryFailure,
	type AlertDestinationDeliveryApi,
} from "@maple/backend-notifications/AlertDestinationDelivery"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { ChatAlertPosterApi } from "@maple/backend-notifications/ChatAlertPoster"
import { incidentAcknowledgedBy } from "@maple/backend-notifications/delivery/transports/chat"
import { ledgerResult, makeDeliverySendLedger } from "@maple/backend-notifications/delivery/send-ledger"
import { EMAIL_DIGEST_THRESHOLD, makeDeliveryDigestOps, planBatchDigests } from "./alert-delivery-digests"
import { makeLatePageOps } from "./alert-delivery-late-pages"
import { claimableDeliveryWhere, DELIVERY_LEASE_TTL_MS, makeDeliveryLeaseOps } from "./alert-delivery-leases"
import { decodeStoredAlertRuleMetadata, selectStoredAlertRules, storedRuleCondition } from "./AlertRuleModel"
import {
	type AlertDestinationStorageError,
	decodeAlertComparatorSync,
	decodeAlertEventTypeSync,
	decodeAlertIncidentIdSync,
	decodeAlertIncidentStatusSync,
	decodeAlertRuleIdSync,
	decodeAlertSeveritySync,
	decodeAlertSignalTypeSync,
	dispatchTierFields,
	encodeJson,
	isolate,
	makeNotificationLinkUrl,
	parseDeliveryPayload,
} from "./alert-service-shared"

export { EMAIL_DIGEST_THRESHOLD }

interface DeliveryAttemptFailure {
	readonly message: string
	readonly kind: string
	readonly retryable: boolean
}

/**
 * Consecutive *terminal* delivery failures after which a destination is
 * auto-disabled.
 *
 * A `retry: "never"` failure is already not retried within its own delivery —
 * but that only bounds one incident. Nothing used to bound the destination, so
 * a webhook whose provider answers 400 forever kept being handed every new
 * incident, failing, and losing the alert silently. Three in a row is enough to
 * separate "this one payload was refused" from "this destination is dead".
 */
const DESTINATION_DISABLE_AFTER_FAILURES = 3
/** Bound on the stored `disabled_reason`; it is a provider sentence, not a log. */
const DISABLED_REASON_MAX_LENGTH = 500

// Deliveries claimed per batch. The drain takes batches until the queue is
// empty or DELIVERY_DRAIN_BUDGET_MS has passed; the rest wait for the next tick.
const DELIVERY_DRAIN_LIMIT = 50
const DELIVERY_DRAIN_BUDGET_MS = 20_000
// Destinations drained at once. Small: each in-flight delivery holds one of the
// invocation's outbound connections, which the Postgres pool also draws on.
const DELIVERY_DESTINATION_CONCURRENCY = 3
// Rows sent at once for one email destination; one incident's rows still go in queue order.
// Email goes through the platform binding, so it holds no outbound connection and has no
// per-destination limit. Other providers stay one at a time: several document per-channel
// or per-integration rate limits, and a dead webhook must not hold several timeouts.
const DELIVERY_ROW_CONCURRENCY = 5

const rowConcurrencyFor = (destination: AlertDestinationRow | undefined) =>
	destination?.type === "email" ? DELIVERY_ROW_CONCURRENCY : 1

const toDeliveryAttemptFailure = (
	error:
		| AlertValidationError
		| AlertDeliveryFailure
		| AlertPersistenceError
		| AlertDestinationStorageError
		| AlertRuleStoredConfigInvalidError,
): DeliveryAttemptFailure => ({
	message: error.message,
	kind: error.error.code,
	// Credentials Maple cannot read are usually a deploy or key rotation in flight, so they
	// take the bounded retries rather than dropping the page on its first attempt.
	retryable:
		error.error.retryable ||
		error._tag === "@maple/http/errors/AlertDestinationDecryptionError" ||
		error._tag === "@maple/http/errors/AlertDestinationStoredConfigInvalidError",
})

/** One destination's rows, or with `ruleId` only the ones that rule queued. */
interface DestinationScope {
	readonly orgId: OrgId
	readonly destinationId: AlertDestinationRow["id"]
	readonly ruleId: AlertRuleId | undefined
}

const inDestinationScope = (
	$: PG.ColumnAccessor<typeof AlertDeliveryEvents.columns>,
	scope: DestinationScope,
) => [
	$.orgId.eq(scope.orgId),
	$.destinationId.eq(scope.destinationId),
	...(scope.ruleId === undefined ? [] : [$.ruleId.eq(scope.ruleId)]),
]

/**
 * When a drain's follow-up runs. It drains the whole destination. A rule's early send fails
 * mid-spread, so its retry waits out the next tick's spread too, or it would split a burst still
 * being queued.
 */
const followUpAt = (
	scope: DestinationScope,
	nextQueuedAt: number | null,
	nextLeaseAt: number | null,
	spreadMs: number,
) => {
	const nextAtMs =
		nextQueuedAt !== null && nextLeaseAt !== null
			? Num.ReducerMin.combine(nextQueuedAt, nextLeaseAt)
			: (nextQueuedAt ?? nextLeaseAt)
	return nextAtMs === null || scope.ruleId === undefined ? nextAtMs : Num.sum(nextAtMs, spreadMs)
}

/**
 * Claims, leases, dispatches, retries, batches (chat/email digests), and auto-disables alert
 * delivery queue rows.
 */
export const makeAlertDeliveryWorker = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly workerId: string
	readonly destinationDelivery: AlertDestinationDeliveryApi
	readonly chatAlertPoster: ChatAlertPosterApi
}) => {
	const { database, runtime, workerId, destinationDelivery, chatAlertPoster } = options
	const { hydrateDestination, dispatchDelivery, composeLinkUrl } = destinationDelivery
	const resolveNotificationLinkUrl = makeNotificationLinkUrl(composeLinkUrl)
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)
	const sendLedger = makeDeliverySendLedger(dbExecute)
	const leases = makeDeliveryLeaseOps({ dbExecute, now, workerId })
	const latePages = makeLatePageOps({ dbExecute, now, makeUuid, destinationDelivery })

	// Exponential backoff up to 15 min, plus 0–999 ms jitter sourced from
	// Effect's `Random` service so tests can fix the seed deterministically.
	const computeRetryDelayMs = Effect.fn("AlertsService.computeRetryDelayMs")(function* (
		attemptNumber: number,
	) {
		const jitter = yield* Random.nextIntBetween(0, 1_000)
		return alertDeliveryRetryDelayMs(attemptNumber, jitter)
	})

	const recordDeliveryFailure = Effect.fn("AlertsService.recordDeliveryFailure")(function* (
		row: AlertDeliveryEventRow,
		currentTime: number,
		failure: DeliveryAttemptFailure,
	) {
		yield* leases.finalizeClaimedDelivery(row.id, currentTime, {
			status: "failed",
			attemptedAt: currentTime,
			errorMessage: failure.message,
		})
		yield* Effect.logWarning("Alert delivery attempt failed").pipe(
			Effect.annotateLogs({
				workerId,
				deliveryKey: row.deliveryKey,
				attemptNumber: row.attemptNumber,
				destinationId: row.destinationId,
				failureKind: failure.kind,
				errorMessage: failure.message,
			}),
		)
	})

	/**
	 * A delivery got through: the destination is alive, so the terminal-failure
	 * streak is over. Guarded on `> 0` so the overwhelmingly common case (a
	 * healthy destination) costs no write.
	 */
	const clearDestinationFailureStreak = Effect.fn("AlertsService.clearDestinationFailureStreak")(function* (
		destinationId: AlertDestinationRow["id"],
		currentTime: number,
	) {
		yield* dbExecute((db) => clearDestinationFailureStreakRow(db, destinationId, currentTime))
	})

	/**
	 * Count a terminal (`retry: "never"`) failure against the destination and
	 * disable it once the streak reaches the threshold.
	 *
	 * One atomic statement on purpose. Conditioning on `enabled = true` makes
	 * it idempotent against two workers finishing failed deliveries at once —
	 * whoever crosses the threshold second finds `enabled = false` and counts
	 * nothing. Folding the disable into the same statement means a concurrent
	 * success (which zeroes the streak) or an admin repair can never lose to
	 * a stale disable decision taken from a streak that no longer exists.
	 */
	const noteTerminalDestinationFailure = Effect.fn("AlertsService.noteTerminalDestinationFailure")(
		function* (
			row: AlertDeliveryEventRow,
			destinationType: string | null,
			currentTime: number,
			failure: DeliveryAttemptFailure,
		) {
			const reason = Str.slice(0, DISABLED_REASON_MAX_LENGTH)(failure.message)
			const counted = yield* dbExecute((db) =>
				recordTerminalDestinationFailureRow(db, {
					destinationId: row.destinationId,
					currentTime,
					reason,
					disableAfterFailures: DESTINATION_DISABLE_AFTER_FAILURES,
				}),
			)

			// None: the `enabled = true` predicate matched no row (already
			// disabled elsewhere) or the update left the destination enabled.
			const disabled = Option.filter(Arr.head(counted), (row) => !row.enabled)
			if (Option.isNone(disabled)) return
			const streak = disabled.value.consecutiveFailures

			// The in-product signal is the setup audit: a disabled destination
			// makes every rule that selects it fail CFG-ALERT-03 ("will evaluate
			// and breach but deliver to nobody"), and `disabledReason` names the
			// provider sentence on the destination itself. There is no org-level
			// notification channel that does not itself go through a destination,
			// so this log is the operator-side signal — same shape as the dead
			// push token path in `MobilePushService`.
			yield* Effect.logWarning(
				"Alert destination auto-disabled after repeated terminal delivery failures",
			).pipe(
				Effect.annotateLogs({
					workerId,
					orgId: row.orgId,
					destinationId: row.destinationId,
					destinationType: destinationType ?? "",
					consecutiveFailures: streak,
					failureKind: failure.kind,
					reason,
				}),
			)
		},
	)

	const processDeliveryBatch = Effect.fn("AlertsService.processDeliveryBatch")(function* (
		deadline: number,
		scope?: DestinationScope,
	) {
		const currentTime = yield* now
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents)
					.select()
					.where(($) => [
						claimableDeliveryWhere($, currentTime),
						...(scope === undefined ? [] : inDestinationScope($, scope)),
					])
					.orderBy(["scheduledAt", "asc"])
					.limit(DELIVERY_DRAIN_LIMIT),
			),
		)

		if (rows.length === 0) {
			return {
				claimedCount: 0,
				processedCount: 0,
				failureCount: 0,
			}
		}

		const uniqueDestinationIds = Arr.dedupe(Arr.map(rows, (r) => r.destinationId))
		const uniqueRuleIds = Arr.dedupe(Arr.map(rows, (r) => r.ruleId))
		const uniqueIncidentIds = Arr.dedupe(
			Arr.filterMap(rows, (r) =>
				r.incidentId != null ? Result.succeed(r.incidentId) : Result.failVoid,
			),
		)

		const [allDestinations, allRules, allIncidents] = yield* Effect.all(
			[
				dbExecute((db) =>
					db.run(
						PG.from(AlertDestinations)
							.select()
							.where(($) => [$.id.in_(...uniqueDestinationIds)]),
					),
				),
				dbExecute((db) =>
					db.run(selectStoredAlertRules().where(($) => [$.id.in_(...uniqueRuleIds)])),
				),
				uniqueIncidentIds.length > 0
					? dbExecute((db) =>
							db.run(
								PG.from(AlertIncidents)
									.select()
									.where(($) => [$.id.in_(...uniqueIncidentIds)]),
							),
						)
					: Effect.succeed<ReadonlyArray<AlertIncidentRow>>([]),
			],
			{ concurrency: "unbounded" },
		)

		const destinationMap = new Map(Arr.map(allDestinations, (r) => [r.id, r]))
		const ruleMap = new Map(Arr.map(allRules, (r) => [r.id, r]))
		const incidentMap = new Map(Arr.map(allIncidents, (r) => [r.id, r]))
		// The ids came off the delivery row and were loaded by id alone, so a row
		// resolves only what its own org owns: anything else reads as missing.
		const ownedBy = <A extends { readonly orgId: OrgId }>(
			row: AlertDeliveryEventRow,
			found: A | undefined,
		): A | undefined => (found?.orgId === row.orgId ? found : undefined)
		const destinationFor = (row: AlertDeliveryEventRow) =>
			ownedBy(row, destinationMap.get(row.destinationId))
		const ruleFor = (row: AlertDeliveryEventRow) => ownedBy(row, ruleMap.get(row.ruleId))
		const incidentFor = (row: AlertDeliveryEventRow) =>
			row.incidentId === null ? undefined : ownedBy(row, incidentMap.get(row.incidentId))

		const processedCount = yield* Ref.make(0)
		const failureCount = yield* Ref.make(0)

		/**
		 * What follows a send that landed, made now or found in the send ledger: its all-clear if
		 * the incident resolved meanwhile, the success write, then the bookkeeping. False when
		 * another worker holds the row, whose outcome stands. `attemptedAt` is the sending claim's
		 * time, never a reclaim's: late page checks read it as when the notification went out.
		 */
		const finishLanded = Effect.fnUntraced(function* (
			row: AlertDeliveryEventRow,
			destinationType: AlertDestinationRow["type"] | undefined,
			result: DispatchResult,
			at: { readonly attemptedAt: number; readonly landedAt: number; readonly resolveIfLate: boolean },
		) {
			// The page landed whatever happens to its claim or its own row, so this runs first.
			if (at.resolveIfLate && result.skipped !== true) {
				yield* latePages.resolveLatePage(row, at.landedAt).pipe(
					Effect.retry({ times: 2 }),
					isolate("A page that landed after its incident resolved could not be resolved", {
						deliveryKey: row.deliveryKey,
					}),
				)
			}
			const held = yield* leases.recordLandedDelivery(row, at.landedAt, {
				attemptedAt: at.attemptedAt,
				providerMessage: result.providerMessage,
				providerReference: result.providerReference,
				responseCode: result.responseCode,
				errorMessage: null,
				status: deliveredStatus(result),
			})
			if (!held) return false

			yield* clearDestinationFailureStreak(row.destinationId, at.attemptedAt)

			if (
				destinationType === "pagerduty" &&
				(row.eventType === "trigger" || row.eventType === "renotify")
			) {
				// The page is recorded as sent and nothing queues this again, so a transient
				// failure is retried here. It never fails the delivery: that would send the page again.
				yield* latePages.acknowledgeLatePage(row, at.attemptedAt).pipe(
					Effect.retry({ times: 2 }),
					isolate("A late page could not be acknowledged at the pager", {
						deliveryKey: row.deliveryKey,
					}),
				)
			}

			// An acknowledgement is not a notification: it must not restart the reminder clock.
			yield* leases.recordIncidentDelivery(row, at.attemptedAt).pipe(
				isolate("A delivered notification could not be recorded on its incident", {
					deliveryKey: row.deliveryKey,
				}),
			)
			return true
		})

		const processOneDelivery = Effect.fn("AlertsService.processOneDelivery")(function* (
			row: AlertDeliveryEventRow,
		) {
			// A fresh read, NOT the batch timestamp: rows run sequentially, so
			// by the time a later row is reached the batch time can be older
			// than DELIVERY_LEASE_TTL_MS — a lease dated from it would be born
			// expired and an overlapping tick could reclaim and re-send the
			// event while this worker is still delivering it.
			const claimTime = yield* now
			const claimed = yield* leases.claimDeliveryEvent(row.id, claimTime)
			if (claimed.length === 0) return
			const leaseUntil = yield* Ref.make(Num.sum(claimTime, DELIVERY_LEASE_TTL_MS))
			const covered = yield* Ref.make<Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>>([row.id])
			yield* Effect.forkScoped(leases.keepDeliveryLease(covered, leaseUntil))

			yield* Ref.update(processedCount, (count) => Num.increment(count))
			yield* Metric.update(AlertingMetrics.deliveriesAttemptedTotal, 1)

			// Sent under an earlier claim whose success write never landed: record it, do not resend.
			const ledgerTarget = {
				orgId: row.orgId,
				destinationId: row.destinationId,
				deliveryKeys: [row.deliveryKey],
			} as const
			const recorded = (yield* sendLedger.sentFor(ledgerTarget)).get(row.deliveryKey)
			if (recorded !== undefined) {
				yield* Effect.annotateCurrentSpan("maple.delivery.ledger_hit", true)
				// The first worker queued any all-clear before its stalled write; this one queues none
				// twice. A late ticket it filed as resolved still needs none.
				yield* finishLanded(row, destinationFor(row)?.type, ledgerResult(recorded), {
					attemptedAt: recorded.attemptedAt,
					landedAt: recorded.sentAt,
					resolveIfLate: recorded.resolveIfLate,
				})
				return
			}

			const destinationRow = destinationFor(row)
			// On the span before anything can fail, so a delivery error issue
			// names the destination it was aimed at without a DB round-trip.
			yield* Effect.annotateCurrentSpan({
				"maple.delivery.destination_id": row.destinationId,
				...(destinationRow ? { "maple.delivery.destination_type": destinationRow.type } : undefined),
			})
			if (!destinationRow) {
				yield* Ref.update(failureCount, (count) => Num.increment(count))
				yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
				yield* recordDeliveryFailure(row, claimTime, {
					message: "Destination not found",
					kind: "destination",
					retryable: false,
				})
				return
			}

			if (!destinationRow.enabled) {
				yield* Ref.update(failureCount, (count) => Num.increment(count))
				yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
				yield* recordDeliveryFailure(row, claimTime, {
					message: "Destination disabled",
					kind: "destination",
					retryable: false,
				})
				return
			}

			const payload = yield* parseDeliveryPayload(row.payloadJson)
			const hydrated = yield* hydrateDestination(destinationRow)
			const incidentRow: AlertIncidentRow | null = incidentFor(row) ?? null
			// A page whose incident has resolved would open an alert the resolve, already sent, can
			// no longer close; an escalation step also stops for an ack. A ticket is still worth
			// filing late, and its transport marks it resolved.
			const stale = yield* latePages.stalePages([row])
			const staleReason = stale.get(row.id)
			const filesLateTickets =
				destinationRow.type === "linear" && !Predicate.hasProperty(row.payloadJson, "escalation")
			// The claim batch's incident can be a drain old: a late ticket is filed as resolved.
			const incidentStatusNow =
				staleReason !== undefined ? "resolved" : (incidentRow?.status ?? "resolved")
			if (staleReason !== undefined && !filesLateTickets) {
				yield* recordDeliveryFailure(row, claimTime, {
					message: staleReason,
					kind: "incident",
					retryable: false,
				})
				return
			}
			// An escalation since the click cleared the ack and paged again: acking now would silence
			// that page. Read now, not from the claim batch, so a just-committed escalation counts.
			const ackIncidentId = row.incidentId
			const isStaleAcknowledgement =
				row.eventType === "acknowledge" &&
				(ackIncidentId === null ||
					(yield* dbExecute((db) =>
						db.run(
							PG.from(AlertIncidents)
								.select("id")
								.where(($) => [
									$.orgId.eq(row.orgId),
									$.id.eq(ackIncidentId),
									$.status.eq("open"),
									$.acknowledgedAt.isNotNull(),
								])
								.limit(1),
						),
					)).length === 0)
			if (isStaleAcknowledgement) {
				yield* leases.finalizeClaimedDelivery(row.id, claimTime, {
					status: "skipped",
					attemptedAt: claimTime,
					providerMessage: "Skipped: the incident is no longer acknowledged",
					providerReference: null,
					responseCode: null,
					errorMessage: null,
				})
				return
			}
			if (
				row.eventType === "resolve" &&
				incidentRow !== null &&
				(destinationRow.type === "pagerduty" || destinationRow.type === "incident-io") &&
				(yield* latePages.resolveClosesNewerPage(row, incidentRow))
			) {
				yield* leases.finalizeClaimedDelivery(row.id, claimTime, {
					status: "skipped",
					attemptedAt: claimTime,
					providerMessage: "Skipped: a newer incident holds this alert at the provider",
					providerReference: null,
					responseCode: null,
					errorMessage: null,
				})
				return
			}
			const ruleRow = ruleFor(row) ?? null
			const payloadRule = payload.rule
			const storedRule = ruleRow ? yield* decodeStoredAlertRuleMetadata(ruleRow) : null
			const groupKey = incidentRow?.groupKey ?? payloadRule?.groupKey ?? null
			const signalType = decodeAlertSignalTypeSync(
				incidentRow?.signalType ?? payloadRule?.signalType ?? "throughput",
			)

			const deliveryStart = yield* now
			const payloadJson = yield* encodeJson(row.payloadJson).pipe(
				Effect.mapError(
					(cause) =>
						new AlertDeliveryError({
							message: "Stored delivery payload could not be encoded",
							cause,
						}),
				),
			)
			const leaseStopped = yield* Ref.make(false)
			const dispatched = yield* dispatchDelivery(
				{
					deliveryKey: row.deliveryKey,
					destination: hydrated.row,
					publicConfig: hydrated.publicConfig,
					secretConfig: hydrated.secretConfig,
					ruleId: decodeAlertRuleIdSync(row.ruleId),
					ruleName: ruleRow?.name ?? payloadRule?.name ?? "Alert",
					groupKey,
					signalType,
					// The rule row is the only place the measured quantity is
					// named — the delivery payload carries just the query kind.
					signalDisplay: resolveSignalDisplay({
						signalType,
						queryBuilderDraft: storedRule?.queryBuilderDraft ?? null,
						rawQueryReducer: ruleRow?.reducer ?? null,
					}),
					// The severity the event was raised at, not where the incident
					// has moved since it was queued.
					severity: decodeAlertSeveritySync(
						payloadRule?.severity ?? incidentRow?.severity ?? "warning",
					),
					...(incidentRow !== null && incidentStatusNow === "open"
						? { incidentSeverity: decodeAlertSeveritySync(incidentRow.severity) }
						: undefined),
					...dispatchTierFields(
						payloadRule?.severities,
						payload.peakSeverity ?? null,
						incidentRow?.peakSeverity ?? incidentRow?.severity ?? null,
						ruleRow === null ? Option.none() : yield* storedRuleCondition(ruleRow),
					),
					comparator: decodeAlertComparatorSync(
						incidentRow?.comparator ?? payloadRule?.comparator ?? "gt",
					),
					threshold: incidentRow?.threshold ?? payloadRule?.threshold ?? 0,
					thresholdUpper: incidentRow?.thresholdUpper ?? payloadRule?.thresholdUpper ?? null,
					windowMinutes: ruleRow?.windowMinutes ?? payloadRule?.windowMinutes ?? 5,
					eventType: decodeAlertEventTypeSync(row.eventType),
					incidentId: row.incidentId ? decodeAlertIncidentIdSync(row.incidentId) : null,
					incidentStatus: decodeAlertIncidentStatusSync(incidentStatusNow),
					incidentAcknowledgedBy: incidentAcknowledgedBy(incidentRow),
					dedupeKey: incidentRow?.dedupeKey ?? String(payload.dedupeKey ?? row.deliveryKey),
					value: payload.observed?.value ?? null,
					sampleCount: payload.observed?.sampleCount ?? null,
					detail: payload.observed?.detail ?? null,
					groupLabel: payloadRule?.groupLabel ?? incidentRow?.groupLabel ?? null,
					template: payload.template ?? storedRule?.notificationTemplate ?? null,
					sparkline: payload.chart?.sparkline ?? null,
					chartUrl: payload.chart?.url ?? null,
					linkUrl: resolveNotificationLinkUrl(
						{
							serviceNames: storedRule?.serviceNames ?? [],
							groupBy: storedRule?.groupBy ?? null,
						},
						groupKey,
						incidentRow === null ? null : row.incidentId,
					),
					isRuleDeleted: ruleRow === null,
					sentAtMs: deliveryStart,
				},
				payloadJson,
				leases.withinDeliveryLease(leaseUntil, leaseStopped),
			).pipe(Effect.result)
			if (Result.isFailure(dispatched)) {
				if (yield* Ref.get(leaseStopped)) return yield* leases.leaveToLease([row])
				return yield* dispatched.failure
			}
			const result = dispatched.success
			const deliveryEnd = yield* now
			// First, in its own write: the success write below can stall past the lease.
			// A late ticket was already filed as resolved; any other page needs its all-clear.
			const resolveIfLate = staleReason === undefined
			// A skip sent nothing a reclaim could repeat: it asks the destination again.
			if (result.skipped !== true)
				yield* sendLedger.recordSent(
					ledgerTarget,
					{ attemptedAt: claimTime, sentAt: deliveryEnd, resolveIfLate },
					result,
				)
			yield* Effect.annotateCurrentSpan(
				"maple.delivery.outcome",
				result.skipped === true ? "skipped" : "delivered",
			)
			yield* Metric.update(
				AlertingMetrics.deliveryAttemptDurationMs,
				Num.subtract(deliveryEnd, deliveryStart),
			)
			if (result.skipped !== true) yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, 1)

			const held = yield* finishLanded(row, destinationRow.type, result, {
				attemptedAt: claimTime,
				landedAt: deliveryEnd,
				resolveIfLate,
			})
			if (!held) return

			yield* Effect.logInfo("Alert delivery attempt succeeded").pipe(
				Effect.annotateLogs({
					workerId,
					deliveryKey: row.deliveryKey,
					attemptNumber: row.attemptNumber,
					destinationId: row.destinationId,
					responseCode: result.responseCode,
				}),
			)
		})

		/** The next attempt of `row`, failed at `failedAt`: its payload, event type and due time. */
		const prepareRetry = Effect.fnUntraced(function* (row: AlertDeliveryEventRow, failedAt: number) {
			// Carry the original delivery payload through the retry. Empty
			// payloads here would force the next attempt to fall back on
			// rule-row defaults, losing observed value, sample count,
			// dedupe context, and links.
			const retryPayload = yield* parseDeliveryPayload(row.payloadJson).pipe(
				// Validate known fields, but retain the original object so additive
				// payload fields (including the CloudEvent) survive every retry.
				// An unreadable one still retries, on rule-row defaults, and says so.
				Effect.catch((error) =>
					Effect.logWarning("Alert delivery retry payload unreadable, retrying without it").pipe(
						Effect.annotateLogs({
							deliveryId: row.id,
							deliveryKey: row.deliveryKey,
							ruleId: row.ruleId,
							errorMessage: error.message,
						}),
						Effect.as({}),
					),
				),
			)
			// Never rewritten, not even the links of an all-clear whose rule went meanwhile: the
			// retry reuses the idempotency key, so it must resend the bytes already sent.
			const retryDelayMs = yield* computeRetryDelayMs(row.attemptNumber)
			return {
				eventType: decodeAlertEventTypeSync(row.eventType),
				payload: retryPayload,
				scheduledAt: Num.sum(failedAt, retryDelayMs),
			}
		})

		const recordFailedAttempt = Effect.fnUntraced(function* (
			row: AlertDeliveryEventRow,
			failure: DeliveryAttemptFailure,
			countsAgainstDestination: boolean,
		) {
			// Fresh for the same reason as the claim in `processOneDelivery`:
			// retry scheduling from the batch timestamp would date the backoff
			// from before this attempt even started.
			const failedAt = yield* now
			yield* Ref.update(failureCount, (count) => Num.increment(count))
			yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
			const willRetry = canRetryAlertDelivery(row.attemptNumber, failure.retryable)
			// Prepared before the write, so the failed mark and its retry commit together: a blip
			// between them used to leave the row terminal with no retry, losing the page.
			const retry = willRetry ? yield* Effect.exit(prepareRetry(row, failedAt)) : null
			const held = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const finalized = yield* db.run(
							PG.update(AlertDeliveryEvents)
								.set({
									status: "failed",
									attemptedAt: failedAt,
									errorMessage: failure.message,
									claimedAt: null,
									claimExpiresAt: null,
									claimedBy: null,
									updatedAt: failedAt,
								})
								.where(($) => [
									$.id.eq(row.id),
									$.status.eq("processing"),
									$.claimedBy.eq(workerId),
								])
								.returning("id"),
						)
						if (finalized.length === 0) return false
						if (retry !== null && Exit.isSuccess(retry)) {
							yield* db.run(
								PG.insertInto(AlertDeliveryEvents)
									.values(
										queuedDeliveryEventRow({
											id: makeUuid(),
											orgId: row.orgId,
											incidentId: row.incidentId,
											ruleId: row.ruleId,
											destinationId: row.destinationId,
											eventType: retry.value.eventType,
											payload: retry.value.payload,
											scheduledAt: retry.value.scheduledAt,
											deliveryKey: row.deliveryKey,
											attemptNumber: Num.increment(row.attemptNumber),
											status: "queued",
											silenceId: null,
										}),
									)
									.onConflictDoNothing(),
							)
						}
						return true
					}),
				),
			)
			// Another worker reclaimed the row and owns its retry; queueing one here would send it again.
			if (!held) {
				yield* Effect.annotateCurrentSpan("maple.delivery.claim_lost", true)
				return
			}
			if (retry !== null && Exit.isFailure(retry)) {
				yield* Effect.logError("Alert delivery retry could not be prepared").pipe(
					Effect.annotateLogs({
						deliveryKey: row.deliveryKey,
						attemptNumber: row.attemptNumber,
						cause: summarizeCause(retry.cause),
					}),
				)
			}

			// A terminal failure is never retried for this delivery, so without
			// this the destination would keep receiving (and losing) every
			// future incident.
			if (countsAgainstDestination) {
				yield* noteTerminalDestinationFailure(
					row,
					destinationFor(row)?.type ?? null,
					failedAt,
					failure,
				)
			}

			yield* Effect.logWarning("Alert delivery attempt failed").pipe(
				Effect.annotateLogs({
					workerId,
					deliveryKey: row.deliveryKey,
					attemptNumber: row.attemptNumber,
					destinationId: row.destinationId,
					failureKind: failure.kind,
					errorMessage: failure.message,
					willRetry,
				}),
			)
		})

		const recoverDeliveryDefect = Effect.fnUntraced(function* (
			row: AlertDeliveryEventRow,
			cause: Cause.Cause<never>,
		) {
			yield* Effect.logError("Alert delivery crashed").pipe(
				Effect.annotateLogs({
					deliveryKey: row.deliveryKey,
					attemptNumber: row.attemptNumber,
					cause: summarizeCause(cause),
				}),
			)
			// Retried through the bounded attempts, since a crash may be transient
			// and nothing was sent. It is Maple's fault, so the destination's
			// failure streak is left alone. A row whose stored data cannot be
			// read fails its retry insert too, and so is not re-queued.
			yield* recordFailedAttempt(
				row,
				{
					message: "Internal error while delivering this notification",
					kind: "internal",
					retryable: true,
				},
				false,
			)
		})

		const recoverDeliveryFailure = (
			row: AlertDeliveryEventRow,
			error:
				| AlertValidationError
				| AlertDeliveryFailure
				| AlertPersistenceError
				| AlertDestinationStorageError
				| AlertRuleStoredConfigInvalidError,
			// False for all but one row of a digest: one refused post is one destination failure.
			countable = true,
		) => {
			const failure = toDeliveryAttemptFailure(error)
			// Only the provider's own refusal counts: a Maple fault (decryption,
			// stored config, validation, persistence) never disables a destination.
			return recordFailedAttempt(
				row,
				failure,
				countable && !failure.retryable && isAlertDeliveryFailure(error),
			)
		}

		const { processDigest } = makeDeliveryDigestOps({
			now,
			destinationDelivery,
			chatAlertPoster,
			resolveNotificationLinkUrl,
			sendLedger,
			leases,
			latePages,
			processedCount,
			ruleFor,
			incidentFor,
			finishLanded,
			recordDeliveryFailure,
			clearDestinationFailureStreak,
			recoverDeliveryFailure,
			recoverDeliveryDefect,
		})
		const { digestOf, laneOf } = planBatchDigests(rows, destinationFor)

		const deliverRow = (row: AlertDeliveryEventRow) => {
			const group = digestOf.get(row.id)
			if (group !== undefined) {
				const destinationRow = destinationFor(row)
				return group[0].id !== row.id || destinationRow === undefined
					? Effect.void
					: processDigest(destinationRow, group).pipe(
							isolate("Alert digest delivery failed", {
								destinationId: destinationRow.id,
							}),
						)
			}
			return processOneDelivery(row).pipe(
				// Ends the lease renewal with the delivery.
				Effect.scoped,
				Effect.catch((error) => recoverDeliveryFailure(row, error)),
				// A crash finalizes the row, so it cannot be re-claimed first on
				// every tick and stall the queue behind it.
				Effect.catchDefect((defect) => recoverDeliveryDefect(row, Cause.die(defect))),
				isolate("Alert delivery recovery failed", { deliveryKey: row.deliveryKey }),
			)
		}

		// The budget is checked per row: a row past it is left unclaimed for the next tick.
		const deliverInTime = (row: AlertDeliveryEventRow) =>
			Effect.flatMap(now, (time) => (time < deadline ? deliverRow(row) : Effect.void))

		// Parallel across destinations, so one dead webhook costs its own rows and not every
		// org's. Within one, an incident's rows go in queue order (an open never lands after its
		// resolve), and different incidents run up to the destination's row concurrency.
		yield* Effect.forEach(
			Record.values(Arr.groupBy(rows, (row) => row.destinationId)),
			(destinationRows) => {
				const destinationRow = destinationFor(destinationRows[0])
				const concurrency = rowConcurrencyFor(destinationRow)
				// One at a time keeps the exact queue order; incident lanes only when rows run in parallel.
				const delivered =
					concurrency === 1
						? Effect.forEach(destinationRows, deliverInTime, { discard: true })
						: Effect.forEach(
								Record.values(Arr.groupBy(destinationRows, laneOf)),
								(lane) => Effect.forEach(lane, deliverInTime, { discard: true }),
								{ concurrency, discard: true },
							)
				return delivered.pipe(
					Effect.withSpan("AlertsService.deliverToDestination", {
						attributes: {
							"maple.delivery.destination_id": destinationRows[0].destinationId,
							"maple.delivery.destination_type": destinationRow?.type ?? "unknown",
							"maple.alerting.delivery_concurrency": concurrency,
							"maple.alerting.delivery_rows": destinationRows.length,
						},
					}),
				)
			},
			{ concurrency: DELIVERY_DESTINATION_CONCURRENCY, discard: true },
		)

		return {
			claimedCount: rows.length,
			processedCount: yield* Ref.get(processedCount),
			failureCount: yield* Ref.get(failureCount),
		}
	})

	// Batches until the queue is drained or the budget is spent, so a burst
	// larger than one batch does not build a backlog across ticks.
	const processQueuedDeliveries = Effect.fn("AlertsService.processQueuedDeliveries")(function* () {
		const currentTimeMs = yield* now
		const deadline = Num.sum(currentTimeMs, DELIVERY_DRAIN_BUDGET_MS)
		// Before the drain, so a repaired all-clear goes out this tick.
		yield* latePages.repairLatePages().pipe(isolate("Late page repair failed", {}))
		yield* sendLedger.prune(currentTimeMs).pipe(isolate("Send ledger prune failed", {}))
		const totals = yield* Ref.make({ processedCount: 0, failureCount: 0 })
		yield* processDeliveryBatch(deadline).pipe(
			Effect.tap((batch) =>
				Ref.update(totals, (sum) => ({
					processedCount: Num.sum(sum.processedCount, batch.processedCount),
					failureCount: Num.sum(sum.failureCount, batch.failureCount),
				})),
			),
			Effect.zipWith(
				now,
				(batch, time) => batch.claimedCount === DELIVERY_DRAIN_LIMIT && time < deadline,
			),
			Effect.repeat({ while: (more) => more }),
		)
		return yield* Ref.get(totals)
	})

	/**
	 * Drains queued deliveries for a single `(orgId, destinationId)` inside its Effect Cluster
	 * `AlertDeliveryDestinationEntity`. Returns the earliest `scheduledAt` of any remaining
	 * retrying/queued rows for that destination, or `null` when drained. With `ruleId`, only that
	 * rule's rows: another rule may still be queueing a burst that must go out as one digest.
	 */
	const processDestinationDeliveries = Effect.fn("AlertsService.processDestinationDeliveries")(function* (
		orgId: OrgId,
		destinationId: AlertDestinationRow["id"],
		ruleId?: AlertRuleId,
	) {
		const currentTimeMs = yield* now
		const deadline = Num.sum(currentTimeMs, DELIVERY_DRAIN_BUDGET_MS)
		const scope = { orgId, destinationId, ruleId }
		yield* processDeliveryBatch(deadline, scope).pipe(
			Effect.zipWith(
				now,
				(batch, time) => batch.claimedCount === DELIVERY_DRAIN_LIMIT && time < deadline,
			),
			Effect.repeat({ while: (more) => more }),
		)
		const [nextQueuedRows, nextLeasedRows] = yield* Effect.all([
			dbExecute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("scheduledAt")
						.where(($) => [...inDestinationScope($, scope), $.status.eq("queued")])
						.orderBy(["scheduledAt", "asc"])
						.limit(1),
				),
			),
			dbExecute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("claimExpiresAt")
						.where(($) => [
							...inDestinationScope($, scope),
							$.status.eq("processing"),
							$.claimExpiresAt.isNotNull(),
						])
						.orderBy(["claimExpiresAt", "asc"])
						.limit(1),
				),
			),
		])
		const nextQueuedAt = nextQueuedRows[0]?.scheduledAt ?? null
		const nextLeaseAt = nextLeasedRows[0]?.claimExpiresAt ?? null
		return { nextAtMs: followUpAt(scope, nextQueuedAt, nextLeaseAt, runtime.schedulerSpreadMs()) }
	})

	/** Finds distinct `(orgId, destinationId)` pairs with claimable delivery rows right now. */
	const listDueDestinations = Effect.fn("AlertsService.listDueDestinations")(function* () {
		const pruneTimeMs = yield* now
		yield* latePages.repairLatePages().pipe(isolate("Late page repair failed", {}))
		yield* sendLedger.prune(pruneTimeMs).pipe(isolate("Send ledger prune failed", {}))
		const discoveryTimeMs = yield* now
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents)
					.select(($) => ({
						orgId: $.orgId,
						destinationId: $.destinationId,
						firstDue: PG.min($.scheduledAt),
					}))
					.where(($) => [claimableDeliveryWhere($, discoveryTimeMs)])
					.groupBy("orgId", "destinationId")
					.orderBy(($) => [
						[PG.min($.scheduledAt), "asc"],
						[$.orgId, "asc"],
						[$.destinationId, "asc"],
					])
					.limit(DELIVERY_DRAIN_LIMIT),
			),
		)
		return Arr.map(rows, (row) => ({ orgId: row.orgId, destinationId: row.destinationId }))
	})

	return { processQueuedDeliveries, processDestinationDeliveries, listDueDestinations } as const
}
