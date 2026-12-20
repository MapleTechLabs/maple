import { alertDeliveryRetryDelayMs, canRetryAlertDelivery } from "@maple/alerting-core"
import {
	AlertDeliveryError,
	type AlertDeliveryFailure,
	type AlertPersistenceError,
	type AlertRuleStoredConfigInvalidError,
	AlertValidationError,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDeliverySends,
	type AlertDeliveryEventRow,
	AlertDestinations,
	type AlertDestinationRow,
	AlertIncidents,
	type AlertIncidentRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Cause,
	Duration,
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
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	acknowledgeDeliveryEventRow,
	lateResolveDeliveryEventRow,
	SKIPPED_POST_PREFIX,
} from "./alert-delivery-rows"
import { makePersistenceError } from "./alert-persistence"
import { resolveSignalDisplay } from "./alert-signal-display"
import { isAlertDeliveryFailure, type AlertDestinationDeliveryApi } from "./AlertDestinationDelivery"
import { decodeStoredAlertRuleMetadata, selectStoredAlertRules, storedRuleCondition } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "./AlertRuntime"
import type { ChatAlertPosterApi } from "./ChatAlertPoster"
import { buildChatDigestBlocks, CHAT_DIGEST_THRESHOLD, type ChatDigestItem } from "./delivery/chat-digest"
import { incidentAcknowledgedBy } from "./delivery/transports/chat"
import type { WithinLease } from "./delivery/Transport"
import { ledgerResult, makeDeliverySendLedger } from "./delivery/send-ledger"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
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
	parseDeliveryPayload,
	type StoredDeliveryPayloadType,
} from "./alert-service-shared"

const STALE_PAGE_MESSAGE = "Not sent: the incident resolved before this page went out"
const STALE_STEP_RESOLVED_MESSAGE = "Not sent: the incident resolved before this escalation step went out"
const STALE_STEP_ACKNOWLEDGED_MESSAGE =
	"Not sent: the incident was acknowledged before this escalation step went out"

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

const DELIVERY_LEASE_TTL_MS = 30_000
/** How far back the late-page repair looks, and how many it repairs per tick. */
const LATE_PAGE_REPAIR_WINDOW_MS = Duration.toMillis(Duration.days(1))
const LATE_PAGE_REPAIR_LIMIT = 50

/** What a late all-clear or pager ack needs from the page it answers. */
type LatePage = Pick<
	AlertDeliveryEventRow,
	"orgId" | "incidentId" | "destinationId" | "eventType" | "payloadJson"
>
/** How long before its claim ends a worker stops sending: clock skew between workers, and the abort. */
const DELIVERY_LEASE_STOP_MARGIN_MS = 5_000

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
/** More queued opens and resolves than this, of one rule for one email destination, go out as one email. */
export const EMAIL_DIGEST_THRESHOLD = 5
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

/**
 * Claims, leases, dispatches, retries, batches (chat digests), and auto-disables alert delivery
 * queue rows.
 */
export const makeAlertDeliveryWorker = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly workerId: string
	readonly destinationDelivery: AlertDestinationDeliveryApi
	readonly chatAlertPoster: ChatAlertPosterApi
	readonly notifications: AlertIncidentNotifications
}) => {
	const { database, runtime, workerId, destinationDelivery, chatAlertPoster, notifications } = options
	const { hydrateDestination, composeLinkUrl, dispatchDelivery, dispatchEmailDigest, buildPayload } =
		destinationDelivery
	const { insertDeliveryEventRecord, resolveNotificationLinkUrl } = notifications
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)
	const sendLedger = makeDeliverySendLedger(dbExecute)

	// Exponential backoff up to 15 min, plus 0–999 ms jitter sourced from
	// Effect's `Random` service so tests can fix the seed deterministically.
	const computeRetryDelayMs = Effect.fn("AlertsService.computeRetryDelayMs")(function* (
		attemptNumber: number,
	) {
		const jitter = yield* Random.nextIntBetween(0, 1_000)
		return alertDeliveryRetryDelayMs(attemptNumber, jitter)
	})

	const claimableDeliveryWhere = (
		$: PG.ColumnAccessor<typeof AlertDeliveryEvents.columns>,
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

	const claimDeliveryEvent = (deliveryEventId: AlertDeliveryEventRow["id"], currentTime: number) =>
		dbExecute((db) =>
			db.run(
				PG.update(AlertDeliveryEvents)
					.set({
						status: "processing",
						claimedAt: currentTime,
						claimExpiresAt: Num.sum(currentTime, DELIVERY_LEASE_TTL_MS),
						claimedBy: workerId,
						updatedAt: currentTime,
					})
					.where(($) => [$.id.eq(deliveryEventId), claimableDeliveryWhere($, currentTime)])
					.returning("id"),
			),
		)

	/** `claimDeliveryEvent` for a digest's rows in one statement; returns the ids it claimed. */
	const claimDeliveryEvents = (
		deliveryEventIds: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>,
		currentTime: number,
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(AlertDeliveryEvents)
					.set({
						status: "processing",
						claimedAt: currentTime,
						claimExpiresAt: Num.sum(currentTime, DELIVERY_LEASE_TTL_MS),
						claimedBy: workerId,
						updatedAt: currentTime,
					})
					.where(($) => [$.id.in_(...deliveryEventIds), claimableDeliveryWhere($, currentTime)])
					.returning("id"),
			),
		).pipe(Effect.map((rows) => new Set(Arr.map(rows, (row) => row.id))))

	const finalizeClaimedDelivery = (
		deliveryEventId: AlertDeliveryEventRow["id"],
		currentTime: number,
		fields: Partial<AlertDeliveryEventRow> & {
			readonly status: "success" | "failed"
		},
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(AlertDeliveryEvents)
					.set({
						...fields,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						updatedAt: currentTime,
					})
					.where(($) => [
						$.id.eq(deliveryEventId),
						$.status.eq("processing"),
						$.claimedBy.eq(workerId),
					])
					.returning("id"),
			),
		).pipe(
			// False when the lease expired and another worker reclaimed the row: its
			// outcome is the one on record, so the caller must not retry or stamp anything.
			Effect.map((rows) => rows.length > 0),
			Effect.tap((held) =>
				held ? Effect.void : Effect.annotateCurrentSpan("maple.delivery.claim_lost", true),
			),
		)

	// The send has landed, so a failed write must never become a failed attempt: its retry
	// would send it again. A blip is retried; past that the row is left to its lease.
	// `updatedAt` keeps when it landed, which the late all-clear repair reads.
	const recordLandedDelivery = (
		row: AlertDeliveryEventRow,
		landedAt: number,
		fields: Omit<Partial<AlertDeliveryEventRow>, "status">,
	) =>
		finalizeClaimedDelivery(row.id, landedAt, { ...fields, status: "success" }).pipe(
			Effect.retry({ times: 2 }),
			Effect.catch((error) =>
				Effect.logError("A delivered notification could not be recorded as sent").pipe(
					Effect.annotateLogs({ deliveryKey: row.deliveryKey, error: error.message }),
					Effect.as(false),
				),
			),
		)

	/**
	 * `recordLandedDelivery` for a digest's rows, which share one outcome, in one statement fenced
	 * like the single write. Returns the ids this worker still held; a failed write holds none.
	 */
	const recordLandedDeliveries = (
		rows: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
		landedAt: number,
		fields: Omit<Partial<AlertDeliveryEventRow>, "status">,
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(AlertDeliveryEvents)
					.set({
						...fields,
						status: "success",
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						updatedAt: landedAt,
					})
					.where(($) => [
						$.id.in_(...Arr.map(rows, (row) => row.id)),
						$.status.eq("processing"),
						$.claimedBy.eq(workerId),
					])
					.returning("id"),
			),
		).pipe(
			Effect.retry({ times: 2 }),
			Effect.map((held) => new Set(Arr.map(held, (row) => row.id))),
			Effect.tap((held) =>
				held.size === rows.length
					? Effect.void
					: Effect.annotateCurrentSpan("maple.delivery.claim_lost", true),
			),
			Effect.catch((error) =>
				Effect.logError("A delivered digest could not be recorded as sent").pipe(
					Effect.annotateLogs({
						deliveryKeys: Arr.join(
							Arr.map(rows, (row) => row.deliveryKey),
							",",
						),
						error: error.message,
					}),
					Effect.as(new Set<AlertDeliveryEventRow["id"]>()),
				),
			),
		)

	// Held while a claimed delivery is being worked: a slow provider (email goes to each member
	// in turn) must not outlast the lease and let another worker send it again. `covered` is
	// the rows still to be sent; it only shrinks, and a row leaves it before this worker finalizes it.
	const keepDeliveryLease = (
		covered: Ref.Ref<Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>>,
		leaseUntil: Ref.Ref<number>,
	) =>
		Effect.gen(function* () {
			const renewedAt = yield* now
			const ids = yield* Ref.get(covered)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.update(AlertDeliveryEvents)
						.set({ claimExpiresAt: Num.sum(renewedAt, DELIVERY_LEASE_TTL_MS) })
						.where(($) => [$.id.in_(...ids), $.status.eq("processing"), $.claimedBy.eq(workerId)])
						.returning("id"),
				),
			)
			// The shared deadline authorizes every covered row, so it moves only when each was
			// renewed: a row another worker reclaimed is lost, and must not ride on the others.
			const renewed = new Set(Arr.map(rows, (row) => row.id))
			const stillCovered = yield* Ref.get(covered)
			if (Arr.every(stillCovered, (id) => renewed.has(id)))
				yield* Ref.set(leaseUntil, Num.sum(renewedAt, DELIVERY_LEASE_TTL_MS))
			return rows.length > 0
		}).pipe(
			// A failed renewal is tried again; only a lost or finished claim ends the loop.
			// It does not extend `leaseUntil`, so `withinDeliveryLease` stops the send in time.
			Effect.orElseSucceed(() => true),
			Effect.delay(Duration.millis(Num.divideUnsafe(DELIVERY_LEASE_TTL_MS, 3))),
			Effect.repeat({ while: (held) => held }),
		)

	// A send step runs only while this worker's last confirmed lease has more than the margin
	// left, and is interrupted when it no longer has: from the lease's end another worker can
	// claim the row and send it too. A stop sets `stopped`, so the row is left to its lease.
	const withinDeliveryLease =
		(leaseUntil: Ref.Ref<number>, stopped: Ref.Ref<boolean>): WithinLease =>
		(effect) => {
			const remaining = Effect.map(Effect.all([Ref.get(leaseUntil), now]), ([until, time]) =>
				Num.subtract(Num.subtract(until, DELIVERY_LEASE_STOP_MARGIN_MS), time),
			)
			const leaseLost = new AlertDeliveryError({
				message: "Stopped before the send: this worker could not renew its delivery claim",
			})
			const lapsed = remaining.pipe(
				Effect.flatMap((left) =>
					left <= 0 ? Effect.succeed(true) : Effect.as(Effect.sleep(Duration.millis(left)), false),
				),
				Effect.repeat({ while: (done) => !done }),
				Effect.andThen(Effect.fail(leaseLost)),
			)
			return Effect.flatMap(remaining, (left) =>
				left <= 0 ? Effect.fail(leaseLost) : Effect.raceFirst(effect, lapsed),
			).pipe(Effect.tapError((error) => (error === leaseLost ? Ref.set(stopped, true) : Effect.void)))
		}

	/**
	 * A send the lease guard stopped is not a failed attempt: the provider never answered it. The
	 * rows stay claimed until the lease ends and the next claim sends them under the same attempt
	 * number. Failing them spent an attempt, and on the last one marked the alert failed unsent.
	 */
	const leaveToLease = (rows: ReadonlyArray<AlertDeliveryEventRow>) =>
		Effect.gen(function* () {
			yield* Effect.annotateCurrentSpan("maple.delivery.lease_stopped", true)
			yield* Effect.logWarning("Alert delivery stopped before its lease ended, left to the lease").pipe(
				Effect.annotateLogs({
					workerId,
					deliveryKeys: Arr.join(
						Arr.map(rows, (row) => row.deliveryKey),
						",",
					),
					attemptNumbers: Arr.join(
						Arr.map(rows, (row) => String(row.attemptNumber)),
						",",
					),
				}),
			)
		})

	/**
	 * A page that reached the pager after someone acknowledged the incident (its first attempts
	 * failed). An acknowledge sent before it landed did not cover it, so one is queued now.
	 */
	const acknowledgeLatePage = Effect.fn("AlertsService.acknowledgeLatePage")(function* (
		row: LatePage,
		nowMs: number,
	) {
		const incidentId = row.incidentId
		if (incidentId === null) return false
		const queued = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const acknowledged = yield* db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.id.eq(incidentId),
								$.status.eq("open"),
								$.acknowledgedAt.isNotNull(),
							])
							.limit(1),
					)
					const incident = Arr.head(acknowledged)
					if (Option.isNone(incident)) return false
					yield* db.run(
						PG.insertInto(AlertDeliveryEvents)
							.values(
								acknowledgeDeliveryEventRow(
									incident.value,
									row.destinationId,
									nowMs,
									makeUuid(),
								),
							)
							.onConflictDoNothing(),
					)
					return true
				}),
			),
		)
		yield* Effect.annotateCurrentSpan("maple.alert.pagerduty_late_ack_queued", queued)
		return queued
	})

	/**
	 * Records a delivered notification on its incident. Deliveries finish out of order, so an
	 * earlier claim never moves `lastNotifiedAt` back or overwrites a later event type; the
	 * first delivery still records one, which is what marks the incident as having told someone.
	 */
	const notifiedUpdate = (
		orgId: AlertDeliveryEventRow["orgId"],
		incidentIds: Arr.NonEmptyReadonlyArray<NonNullable<AlertDeliveryEventRow["incidentId"]>>,
		eventType: AlertDeliveryEventRow["eventType"],
		claimTime: number,
	) => {
		const columns = AlertIncidents.columns
		return PG.update(AlertIncidents)
			.set(($) => ({
				lastDeliveredEventType: PG.caseWhen(
					[
						[
							PG.or(
								$.lastDeliveredEventType.isNull(),
								$.lastNotifiedAt.isNull(),
								$.lastNotifiedAt.lte(claimTime),
							),
							PG.typedValue(columns.lastDeliveredEventType, eventType),
						],
					],
					$.lastDeliveredEventType,
				),
				lastNotifiedAt: PG.greatest(
					$.lastNotifiedAt,
					PG.typedValue(columns.lastNotifiedAt, claimTime),
				),
				updatedAt: claimTime,
			}))
			.where(($) => [$.orgId.eq(orgId), $.id.in_(...incidentIds)])
	}

	const recordIncidentDelivery = (row: AlertDeliveryEventRow, claimTime: number) => {
		const incidentId = row.incidentId
		if (incidentId === null || row.eventType === "acknowledge") return Effect.void
		return dbExecute((db) =>
			db.run(notifiedUpdate(row.orgId, [incidentId], row.eventType, claimTime)),
		).pipe(Effect.asVoid)
	}

	/**
	 * `notifiedUpdate` over many incidents without waiting on any: a multi-row write that waits
	 * holds the rows it has, and can deadlock a bulk resolve. Rows another transaction holds are
	 * left out and returned, for one write each, which holds nothing while it waits.
	 */
	const markIncidentsNotified = (
		orgId: AlertDeliveryEventRow["orgId"],
		incidentIds: Arr.NonEmptyReadonlyArray<NonNullable<AlertDeliveryEventRow["incidentId"]>>,
		eventType: AlertDeliveryEventRow["eventType"],
		claimTime: number,
	) =>
		dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const free = yield* db.run(
						PG.from(AlertIncidents)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...incidentIds)])
							.forUpdate({ skipLocked: true }),
					)
					const freeIds = Arr.map(free, (row) => row.id)
					if (Arr.isReadonlyArrayNonEmpty(freeIds))
						yield* db.run(notifiedUpdate(orgId, freeIds, eventType, claimTime))
					const taken = new Set(freeIds)
					return Arr.filter(incidentIds, (id) => !taken.has(id))
				}),
			),
		).pipe(
			Effect.flatMap((held) =>
				Effect.forEach(
					held,
					(id) =>
						dbExecute((db) => db.run(notifiedUpdate(orgId, [id], eventType, claimTime))).pipe(
							isolate("A delivered notification could not be recorded on its incident", {
								incidentId: id,
							}),
						),
					{ discard: true },
				),
			),
		)

	/**
	 * `recordIncidentDelivery` for a digest's rows, which share one claim time: one statement per
	 * event type. An incident with two rows ends on its last, as the rows one by one would leave it.
	 */
	const recordIncidentDeliveries = (rows: ReadonlyArray<AlertDeliveryEventRow>, claimTime: number) => {
		const lastPerIncident = new Map(
			Arr.filterMap(rows, (row) =>
				row.incidentId === null || row.eventType === "acknowledge"
					? Result.failVoid
					: Result.succeed([`${row.orgId}\u0000${row.incidentId}`, row] as const),
			),
		)
		const groups = Arr.groupBy(
			Arr.fromIterable(lastPerIncident.values()),
			(row) => `${row.orgId}\u0000${row.eventType}`,
		)
		return Effect.forEach(
			Record.values(groups),
			(group) => {
				const first = group[0]
				const incidentIds = Arr.filterMap(group, (row) =>
					row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
				)
				// Isolated per event type, so one failed write leaves the other groups recorded.
				return Arr.isReadonlyArrayNonEmpty(incidentIds)
					? markIncidentsNotified(first.orgId, incidentIds, first.eventType, claimTime).pipe(
							isolate("A delivered digest could not be recorded on its incidents", {
								eventType: first.eventType,
								incidents: incidentIds.length,
							}),
						)
					: Effect.void
			},
			{ discard: true },
		)
	}

	/** The canonical resolve payload for `incident`, with the rule fields its page was sent with. */
	const buildLateResolvePayload = (
		incident: AlertIncidentRow,
		page: StoredDeliveryPayloadType,
		nowMs: number,
	) =>
		buildPayload(
			{
				eventType: "resolve",
				incidentId: decodeAlertIncidentIdSync(incident.id),
				incidentStatus: decodeAlertIncidentStatusSync(incident.status),
				dedupeKey: incident.dedupeKey,
				ruleId: decodeAlertRuleIdSync(incident.ruleId),
				ruleName: incident.ruleName,
				groupKey: incident.groupKey,
				groupLabel: incident.groupLabel ?? page.rule?.groupLabel ?? null,
				signalType: decodeAlertSignalTypeSync(incident.signalType),
				severity: decodeAlertSeveritySync(incident.severity),
				...dispatchTierFields(
					page.rule?.severities,
					page.peakSeverity ?? null,
					incident.peakSeverity,
					Option.none(),
				),
				comparator: decodeAlertComparatorSync(incident.comparator),
				threshold: incident.threshold,
				thresholdUpper: incident.thresholdUpper,
				windowMinutes: page.rule?.windowMinutes ?? 5,
				value: incident.lastObservedValue,
				sampleCount: incident.lastSampleCount,
				template: page.template ?? null,
				linkUrl: page.linkUrl ?? composeLinkUrl(null, incident.id),
				sentAtMs: nowMs,
			},
			incident.orgId,
		)

	/**
	 * A page that landed after its incident resolved (it passed the stale check, then the resolve
	 * won the race). The all-clear, if any, did not cover it, so one is queued for its destination
	 * unless a resolve sent or claimed after the page landed, or still waiting, already will.
	 */
	const resolveLatePage = Effect.fn("AlertsService.resolveLatePage")(function* (
		row: LatePage,
		landedAt: number,
	) {
		const incidentId = row.incidentId
		if (incidentId === null || (row.eventType !== "trigger" && row.eventType !== "renotify")) return false
		const page = yield* parseDeliveryPayload(row.payloadJson)
		const queued = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// Locked so two workers landing pages on one incident queue one all-clear. Selected by
					// id alone, then checked: a status filter would skip a row a resolve has locked but
					// not committed, where the lock waits for the commit and then reads it resolved.
					const locked = yield* db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(row.orgId), $.id.eq(incidentId)])
							.forUpdate(),
					)
					const incident = Arr.head(locked)
					if (Option.isNone(incident) || incident.value.status === "open") return false
					const covering = yield* db.run(
						PG.from(AlertDeliveryEvents)
							.select("id")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.incidentId.eq(incidentId),
								$.destinationId.eq(row.destinationId),
								$.eventType.eq("resolve"),
								PG.or(
									$.status.eq("queued"),
									PG.and($.status.eq("processing"), $.claimedAt.gte(landedAt)),
									PG.and($.status.eq("success"), $.attemptedAt.gte(landedAt)),
								),
							])
							.limit(1),
					)
					if (covering.length > 0) return false
					const nowMs = yield* now
					const payload = yield* buildLateResolvePayload(incident.value, page, nowMs)
					yield* db.run(
						PG.insertInto(AlertDeliveryEvents)
							.values(
								lateResolveDeliveryEventRow(
									incident.value,
									row.destinationId,
									payload,
									nowMs,
									makeUuid(),
								),
							)
							.onConflictDoNothing(),
					)
					return true
				}),
			),
		)
		yield* Effect.annotateCurrentSpan("maple.alert.late_page_resolve_queued", queued)
		return queued
	})

	/**
	 * The pages among a landed digest's rows whose incident is not seen open, read in one pass:
	 * `resolveLatePage` returns false for every other row without a write. An incident another
	 * transaction holds (a resolve in flight) is skipped, not waited on, and stays a candidate.
	 */
	const lateResolveCandidates = Effect.fn("AlertsService.lateResolveCandidates")(function* (
		rows: ReadonlyArray<AlertDeliveryEventRow>,
	) {
		const pages = Arr.filter(
			rows,
			(row) => (row.eventType === "trigger" || row.eventType === "renotify") && row.incidentId !== null,
		)
		const incidentIds = Arr.dedupe(
			Arr.filterMap(pages, (row) =>
				row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
			),
		)
		const orgIds = Arr.dedupe(Arr.map(pages, (row) => row.orgId))
		if (!Arr.isReadonlyArrayNonEmpty(incidentIds) || !Arr.isReadonlyArrayNonEmpty(orgIds)) return []
		// SKIP LOCKED: a multi-row lock that waits could deadlock a bulk resolve.
		const incidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id", "orgId", "status")
					.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...incidentIds)])
					.forUpdate({ skipLocked: true }),
			),
		)
		const seenOpen = new Set(
			Arr.filterMap(incidents, (incident) =>
				incident.status === "open"
					? Result.succeed(`${incident.orgId}:${incident.id}`)
					: Result.failVoid,
			),
		)
		return Arr.filter(pages, (row) => !seenOpen.has(`${row.orgId}:${row.incidentId}`))
	})

	/**
	 * Pages that landed after their incident resolved, or after it was acknowledged at a pager,
	 * with no all-clear or ack after them: the worker's own write for it failed. One read across
	 * orgs, bounded to a day; a page landed under a lease ago may still be getting its answer.
	 */
	const selectUnansweredLatePages = (currentTime: number) => {
		const windowStart = Num.subtract(currentTime, LATE_PAGE_REPAIR_WINDOW_MS)
		const settledBefore = Num.subtract(currentTime, DELIVERY_LEASE_TTL_MS)
		return dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents, "p")
					.innerJoin(AlertIncidents, "i", (p, i) => p.incidentId.eq(i.id).and(p.orgId.eq(i.orgId)))
					.innerJoin(AlertDestinations, "d", (p, d) =>
						p.destinationId.eq(d.id).and(p.orgId.eq(d.orgId)),
					)
					.leftJoin(AlertDeliverySends, "s", (p, s) =>
						s.orgId
							.eq(p.orgId)
							.and(s.destinationId.eq(p.destinationId))
							.and(s.deliveryKey.eq(p.deliveryKey)),
					)
					.select(($) => ({
						orgId: $.orgId,
						incidentId: $.incidentId,
						destinationId: $.destinationId,
						eventType: $.eventType,
						payloadJson: $.payloadJson,
						deliveryKey: $.deliveryKey,
						landedAt: $.updatedAt,
						incidentStatus: $.i.status,
					}))
					.where(($) => {
						// Anything queued, created, claimed or tried after the page landed answers it.
						const answered = (eventType: "resolve" | "acknowledge") =>
							PG.exists(
								PG.from(AlertDeliveryEvents, "c")
									.select(() => ({ one: PG.lit(1) }))
									.where((c) => [
										c.orgId.eq($.orgId),
										c.incidentId.eq($.incidentId),
										c.destinationId.eq($.destinationId),
										c.eventType.eq(eventType),
										PG.or(
											c.status.eq("queued"),
											c.createdAt.gte($.updatedAt),
											c.claimedAt.gte($.updatedAt),
											c.attemptedAt.gte($.updatedAt),
										),
									]),
							)
						return [
							$.status.eq("success"),
							$.eventType.in_("trigger", "renotify"),
							PG.or(
								$.providerMessage.isNull(),
								PG.not($.providerMessage.startsWith(SKIPPED_POST_PREFIX)),
							),
							$.scheduledAt.gte(windowStart),
							$.updatedAt.gte(windowStart),
							$.updatedAt.lte(settledBefore),
							PG.or(
								// A page can land after commit with an earlier timestamp after
								// clock rollback. Check for an answer on the closed incident
								// instead of ordering the landing by the displayed close time.
								PG.and(
									$.i.status.neq("open"),
									// Linear can file a ticket as already resolved. Trust the sender's
									// decision across clock changes. Only infer it if the ledger write failed.
									PG.or(
										$.d.type.neq("linear"),
										$.s.resolveIfLate.eq(true),
										PG.and($.s.deliveryKey.isNull(), $.i.resolvedAt.gte($.attemptedAt)),
									),
									PG.not(answered("resolve")),
								),
								// An ack commits with its own pager acks, so any time works: one after the
								// landing that saw the page sent answered it above.
								PG.and(
									$.d.type.eq("pagerduty"),
									$.i.status.eq("open"),
									$.i.acknowledgedAt.isNotNull(),
									PG.not(answered("acknowledge")),
								),
							),
						]
					})
					.orderBy(["landedAt", "asc"])
					.limit(LATE_PAGE_REPAIR_LIMIT),
			),
		)
	}

	/** Queues the all-clear or pager ack a late page never got, so the pager does not stay open. */
	const repairLatePages = Effect.fn("AlertsService.repairLatePages")(function* () {
		const currentTime = yield* now
		const pages = yield* selectUnansweredLatePages(currentTime)
		const outcomes = yield* Ref.make({ queued: 0, failed: 0 })
		yield* Effect.forEach(
			pages,
			(page) =>
				(page.incidentStatus === "open"
					? Effect.flatMap(now, (nowMs) => acknowledgeLatePage(page, nowMs))
					: resolveLatePage(page, page.landedAt)
				).pipe(
					Effect.retry({ times: 2 }),
					Effect.tap((queued) =>
						queued
							? Ref.update(outcomes, (o) => ({ ...o, queued: Num.increment(o.queued) }))
							: Effect.void,
					),
					Effect.tapCause(() =>
						Ref.update(outcomes, (o) => ({ ...o, failed: Num.increment(o.failed) })),
					),
					isolate("A late page's all-clear or ack could not be repaired", {
						deliveryKey: page.deliveryKey,
					}),
				),
			{ discard: true },
		)
		const { queued, failed } = yield* Ref.get(outcomes)
		yield* Metric.update(AlertingMetrics.latePagesRepairedTotal, queued)
		yield* Metric.update(AlertingMetrics.latePageRepairsFailedTotal, failed)
		yield* Effect.annotateCurrentSpan({
			"maple.alert.late_pages_found": pages.length,
			"maple.alert.late_page_repairs": queued,
			"maple.alert.late_page_repairs_failed": failed,
		})
	})

	/**
	 * Paging providers key an alert by rule and group, not by incident. A resolve must not go out
	 * while a newer open incident has paged that destination under the same key: it would close
	 * the newer page. That incident's own resolve closes it later.
	 */
	const resolveClosesNewerPage = Effect.fn("AlertsService.resolveClosesNewerPage")(function* (
		row: AlertDeliveryEventRow,
		incident: AlertIncidentRow,
	) {
		const newer = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.dedupeKey.eq(incident.dedupeKey),
						$.status.eq("open"),
						$.id.neq(incident.id),
					]),
			),
		)
		const newerIds = Arr.map(newer, (candidate) => candidate.id)
		if (!Arr.isReadonlyArrayNonEmpty(newerIds)) return false
		const landed = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents)
					.select("id")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.incidentId.in_(...newerIds),
						$.destinationId.eq(row.destinationId),
						$.eventType.in_("trigger", "renotify"),
						// A claimed page may already be at the provider, so it holds the key too.
						$.status.in_("success", "processing"),
					])
					.limit(1),
			),
		)
		return landed.length > 0
	})

	/**
	 * The pages among `rows` that must no longer go out, with why: a trigger or reminder whose
	 * incident resolved (or is gone), and an escalation step whose incident was acknowledged.
	 * Read now, not from the claim batch, which can be a drain old.
	 */
	const stalePages = Effect.fn("AlertsService.stalePages")(function* (
		rows: ReadonlyArray<AlertDeliveryEventRow>,
	) {
		const pages = Arr.filter(
			rows,
			(row) => (row.eventType === "trigger" || row.eventType === "renotify") && row.incidentId !== null,
		)
		const incidentIds = Arr.dedupe(
			Arr.filterMap(pages, (row) =>
				row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
			),
		)
		const orgIds = Arr.dedupe(Arr.map(pages, (row) => row.orgId))
		if (!Arr.isReadonlyArrayNonEmpty(incidentIds) || !Arr.isReadonlyArrayNonEmpty(orgIds)) {
			return new Map<string, string>()
		}
		const incidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id", "orgId", "status", "acknowledgedAt")
					.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...incidentIds)]),
			),
		)
		const byKey = new Map(
			Arr.map(incidents, (incident) => [`${incident.orgId}:${incident.id}`, incident]),
		)
		const reasonOf = (row: AlertDeliveryEventRow): ReadonlyArray<readonly [string, string]> => {
			const incident = byKey.get(`${row.orgId}:${row.incidentId}`)
			const isStep = Predicate.hasProperty(row.payloadJson, "escalation")
			// A missing incident went with its rule, which queued the all-clear already.
			if (incident === undefined || incident.status !== "open") {
				return [[row.id, isStep ? STALE_STEP_RESOLVED_MESSAGE : STALE_PAGE_MESSAGE]]
			}
			return isStep && incident.acknowledgedAt !== null
				? [[row.id, STALE_STEP_ACKNOWLEDGED_MESSAGE]]
				: []
		}
		return new Map<string, string>(Arr.flatMap(pages, reasonOf))
	})

	const recordDeliveryFailure = Effect.fn("AlertsService.recordDeliveryFailure")(function* (
		row: AlertDeliveryEventRow,
		currentTime: number,
		failure: DeliveryAttemptFailure,
	) {
		yield* finalizeClaimedDelivery(row.id, currentTime, {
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
		yield* dbExecute((db) =>
			db.run(
				PG.update(AlertDestinations)
					.set({
						consecutiveFailures: 0,
						lastFailureAt: null,
						updatedAt: currentTime,
					})
					.where(($) => [$.id.eq(destinationId), $.consecutiveFailures.gte(1)]),
			),
		)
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
				db.run(
					PG.update(AlertDestinations)
						.set(($) => {
							const crossesThreshold = $.consecutiveFailures
								.add(1)
								.gte(DESTINATION_DISABLE_AFTER_FAILURES)
							const columns = AlertDestinations.columns
							return {
								consecutiveFailures: $.consecutiveFailures.add(1),
								lastFailureAt: currentTime,
								updatedAt: currentTime,
								enabled: PG.caseWhen(
									[[crossesThreshold, PG.typedValue(columns.enabled, false)]],
									$.enabled,
								),
								disabledAt: PG.caseWhen(
									[[crossesThreshold, PG.typedValue(columns.disabledAt, currentTime)]],
									$.disabledAt,
								),
								disabledReason: PG.caseWhen(
									[[crossesThreshold, PG.typedValue(columns.disabledReason, reason)]],
									$.disabledReason,
								),
							}
						})
						.where(($) => [$.id.eq(row.destinationId), $.enabled.eq(true)])
						.returning("consecutiveFailures", "enabled"),
				),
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
		scope?: { readonly orgId: OrgId; readonly destinationId: AlertDestinationRow["id"] },
	) {
		const currentTime = yield* now
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertDeliveryEvents)
					.select()
					.where(($) => [
						claimableDeliveryWhere($, currentTime),
						...(scope === undefined
							? []
							: [$.orgId.eq(scope.orgId), $.destinationId.eq(scope.destinationId)]),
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
			result: {
				readonly providerMessage: string
				readonly providerReference: string | null
				readonly responseCode: number | null
			},
			at: { readonly attemptedAt: number; readonly landedAt: number; readonly resolveIfLate: boolean },
		) {
			// The page landed whatever happens to its claim or its own row, so this runs first.
			if (at.resolveIfLate && !Str.startsWith(SKIPPED_POST_PREFIX)(result.providerMessage)) {
				yield* resolveLatePage(row, at.landedAt).pipe(
					Effect.retry({ times: 2 }),
					isolate("A page that landed after its incident resolved could not be resolved", {
						deliveryKey: row.deliveryKey,
					}),
				)
			}
			const held = yield* recordLandedDelivery(row, at.landedAt, {
				attemptedAt: at.attemptedAt,
				providerMessage: result.providerMessage,
				providerReference: result.providerReference,
				responseCode: result.responseCode,
				errorMessage: null,
			})
			if (!held) return false

			yield* clearDestinationFailureStreak(row.destinationId, at.attemptedAt)

			if (
				destinationType === "pagerduty" &&
				(row.eventType === "trigger" || row.eventType === "renotify")
			) {
				// The page is recorded as sent and nothing queues this again, so a transient
				// failure is retried here. It never fails the delivery: that would send the page again.
				yield* acknowledgeLatePage(row, at.attemptedAt).pipe(
					Effect.retry({ times: 2 }),
					isolate("A late page could not be acknowledged at the pager", {
						deliveryKey: row.deliveryKey,
					}),
				)
			}

			// An acknowledgement is not a notification: it must not restart the reminder clock.
			yield* recordIncidentDelivery(row, at.attemptedAt).pipe(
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
			const claimed = yield* claimDeliveryEvent(row.id, claimTime)
			if (claimed.length === 0) return
			const leaseUntil = yield* Ref.make(Num.sum(claimTime, DELIVERY_LEASE_TTL_MS))
			const covered = yield* Ref.make<Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>>([row.id])
			yield* Effect.forkScoped(keepDeliveryLease(covered, leaseUntil))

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
			const stale = yield* stalePages([row])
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
				yield* finalizeClaimedDelivery(row.id, claimTime, {
					status: "success",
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
				(yield* resolveClosesNewerPage(row, incidentRow))
			) {
				yield* finalizeClaimedDelivery(row.id, claimTime, {
					status: "success",
					attemptedAt: claimTime,
					providerMessage: `${SKIPPED_POST_PREFIX} a newer incident holds this alert at the provider`,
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
				withinDeliveryLease(leaseUntil, leaseStopped),
			).pipe(Effect.result)
			if (Result.isFailure(dispatched)) {
				if (yield* Ref.get(leaseStopped)) return yield* leaveToLease([row])
				return yield* dispatched.failure
			}
			const result = dispatched.success
			const deliveryEnd = yield* now
			// First, in its own write: the success write below can stall past the lease.
			// A late ticket was already filed as resolved; any other page needs its all-clear.
			const resolveIfLate = staleReason === undefined
			yield* sendLedger.recordSent(
				ledgerTarget,
				{ attemptedAt: claimTime, sentAt: deliveryEnd, resolveIfLate },
				result,
			)
			yield* Metric.update(
				AlertingMetrics.deliveryAttemptDurationMs,
				Num.subtract(deliveryEnd, deliveryStart),
			)
			yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, 1)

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

		const recoverDeliveryDefect = Effect.fnUntraced(function* (
			row: AlertDeliveryEventRow,
			defect: unknown,
		) {
			yield* Effect.logError("Alert delivery crashed").pipe(
				Effect.annotateLogs({
					deliveryKey: row.deliveryKey,
					attemptNumber: row.attemptNumber,
					cause: summarizeCause(Cause.die(defect)),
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
							yield* insertDeliveryEventRecord(
								db,
								row.orgId,
								row.incidentId,
								row.ruleId,
								row.destinationId,
								retry.value.eventType,
								retry.value.payload,
								retry.value.scheduledAt,
								row.deliveryKey,
								Num.increment(row.attemptNumber),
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

		// A chat digest shows where each incident stands now; an email digest, like a single
		// alert email, the severity its event was raised at.
		const digestItemAt = (severityOf: "incident" | "event") =>
			Effect.fnUntraced(function* (row: AlertDeliveryEventRow) {
				const incident = incidentFor(row) ?? null
				const ruleRow = ruleFor(row) ?? null
				// Best effort per line: one unreadable payload must not sink the whole digest.
				const parsedPayload = yield* Effect.option(parseDeliveryPayload(row.payloadJson))
				const payloadRule = Option.getOrUndefined(parsedPayload)?.rule
				const storedRule =
					ruleRow === null
						? null
						: yield* Effect.option(decodeStoredAlertRuleMetadata(ruleRow)).pipe(
								Effect.map(Option.getOrNull),
							)
				const groupKey = incident?.groupKey ?? payloadRule?.groupKey ?? null
				const signalType = ruleRow?.signalType ?? incident?.signalType ?? payloadRule?.signalType
				return {
					ruleName: ruleRow?.name ?? payloadRule?.name ?? "Alert",
					eventType: row.eventType,
					severity: decodeAlertSeveritySync(
						(severityOf === "incident"
							? (incident?.severity ?? payloadRule?.severity)
							: (payloadRule?.severity ?? incident?.severity)) ?? "warning",
					),
					groupKey,
					groupLabel: payloadRule?.groupLabel ?? incident?.groupLabel ?? null,
					...(signalType === undefined ? undefined : { signalType }),
					linkUrl: resolveNotificationLinkUrl(
						{
							serviceNames: storedRule?.serviceNames ?? [],
							groupBy: storedRule?.groupBy ?? null,
						},
						groupKey,
						incident === null ? null : row.incidentId,
					),
				} satisfies ChatDigestItem
			})
		const chatDigestItem = digestItemAt("incident")
		const emailDigestItem = digestItemAt("event")

		const finalizeDigest = Effect.fnUntraced(function* (
			destinationRow: AlertDestinationRow,
			claimed: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
			claimTime: number,
			result: {
				readonly providerMessage: string
				readonly providerReference: string | null
				readonly posted: boolean
			},
		) {
			const landedAt = yield* now
			// First, in its own write, as for a single delivery. A skipped post reached nobody.
			if (result.posted)
				yield* sendLedger.recordSent(
					{
						orgId: destinationRow.orgId,
						destinationId: destinationRow.id,
						deliveryKeys: Arr.map(claimed, (row) => row.deliveryKey),
					},
					// A digest's stale pages are failed, not sent: every sent row needs its all-clear.
					{ attemptedAt: claimTime, sentAt: landedAt, resolveIfLate: true },
					{
						providerMessage: result.providerMessage,
						providerReference: result.providerReference,
						responseCode: null,
					},
				)
			yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, claimed.length)
			// Before any row is finalized, so a failed write cannot strand a later row's all-clear.
			// A digest the workspace skipped reached nobody and needs none.
			if (result.posted) {
				// Only a page whose incident left open can need one. A failed read tries every row.
				const late = yield* lateResolveCandidates(claimed).pipe(
					Effect.retry({ times: 2 }),
					Effect.catch((error) =>
						Effect.logWarning("A digest's late pages could not be read, checking each row").pipe(
							Effect.annotateLogs({ error: error.message }),
							Effect.as<ReadonlyArray<AlertDeliveryEventRow>>(claimed),
						),
					),
				)
				yield* Effect.forEach(
					late,
					(row) =>
						resolveLatePage(row, landedAt).pipe(
							Effect.retry({ times: 2 }),
							isolate("A page that landed after its incident resolved could not be resolved", {
								deliveryKey: row.deliveryKey,
							}),
						),
					{ discard: true },
				)
			}
			// The rows share one outcome, so each write covers them all, fenced by this worker's claim.
			const held = yield* recordLandedDeliveries(claimed, landedAt, {
				attemptedAt: claimTime,
				providerMessage: result.providerMessage,
				providerReference: result.providerReference,
				responseCode: null,
				errorMessage: null,
			})
			yield* recordIncidentDeliveries(
				Arr.filter(claimed, (row) => held.has(row.id)),
				claimTime,
			).pipe(
				isolate("A delivered digest could not be recorded on its incidents", {
					destinationId: destinationRow.id,
				}),
			)
			yield* clearDestinationFailureStreak(destinationRow.id, claimTime)
		})

		/** The chat post of a digest; a skipped workspace is a success that reached nobody. */
		const sendChatDigest = (
			destinationRow: AlertDestinationRow,
			sendable: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
			claimTime: number,
		) =>
			Effect.gen(function* () {
				const hydrated = yield* hydrateDestination(destinationRow)
				const config = hydrated.secretConfig
				if (config.type !== "chat")
					return yield* new AlertValidationError({
						message: "Chat destination has a non-chat config",
						details: [],
					})
				const items = yield* Effect.forEach(sendable, chatDigestItem)
				const posted = yield* chatAlertPoster.post({
					orgId: destinationRow.orgId,
					workspaceId: config.workspaceId,
					channelId: config.channelId,
					blocks: buildChatDigestBlocks(items, composeLinkUrl(null), claimTime),
				})
				return {
					providerMessage:
						posted.messageId === null
							? `${SKIPPED_POST_PREFIX} alert notifications are off for this ${posted.connectorName} workspace`
							: `Delivered to ${posted.connectorName} #${config.channelName} in a digest of ${sendable.length}`,
					providerReference: posted.messageId,
					posted: posted.messageId !== null,
				}
			})

		/**
		 * One email for a burst of one rule's opens and resolves, to each member. Each member's
		 * send stops before `leaseUntil`, which `processDigest` keeps renewing.
		 */
		const sendEmailDigest = (
			destinationRow: AlertDestinationRow,
			sendable: Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow>,
			leaseUntil: Ref.Ref<number>,
			leaseStopped: Ref.Ref<boolean>,
		) =>
			Effect.gen(function* () {
				const hydrated = yield* hydrateDestination(destinationRow)
				const config = hydrated.secretConfig
				if (config.type !== "email")
					return yield* new AlertValidationError({
						message: "Email destination has a non-email config",
						details: [],
					})
				const items = yield* Effect.forEach(sendable, emailDigestItem)
				const first = sendable[0]
				const result = yield* dispatchEmailDigest(
					destinationRow,
					config.members,
					decodeAlertRuleIdSync(first.ruleId),
					ruleFor(first)?.name ?? items[0].ruleName,
					ruleFor(first) === undefined,
					items,
					withinDeliveryLease(leaseUntil, leaseStopped),
				)
				return {
					providerMessage: `${result.providerMessage} in a digest of ${sendable.length}`,
					providerReference: null,
					posted: true,
				}
			})

		// One message for a burst to one destination; each row still finalizes on its own.
		const processDigest = Effect.fn("AlertsService.processDigest")(function* (
			destinationRow: AlertDestinationRow,
			group: ReadonlyArray<AlertDeliveryEventRow>,
		) {
			const claimTime = yield* now
			if (!Arr.isReadonlyArrayNonEmpty(group)) return
			const claimedIds = yield* claimDeliveryEvents(
				Arr.map(group, (row) => row.id),
				claimTime,
			)
			const claimed = Arr.filter(group, (row) => claimedIds.has(row.id))
			if (!Arr.isReadonlyArrayNonEmpty(claimed)) return
			// Rows a stalled earlier digest already sent are recorded from the ledger, not sent again.
			const recorded = yield* sendLedger.sentFor({
				orgId: destinationRow.orgId,
				destinationId: destinationRow.id,
				deliveryKeys: Arr.map(claimed, (row) => row.deliveryKey),
			})
			const unsent = Arr.filter(claimed, (row) => !recorded.has(row.deliveryKey))
			// An email digest's unsent claims are renewed together until each has its outcome, so no
			// other worker can reclaim one between the send and its finalize. Recovered rows are never
			// renewed: one locked by a stalled write would block the renewal and run the others out.
			const leaseUntil = yield* Ref.make(Num.sum(claimTime, DELIVERY_LEASE_TTL_MS))
			const covered = yield* Ref.make<Arr.NonEmptyReadonlyArray<AlertDeliveryEventRow["id"]>>(
				Arr.map(Arr.isReadonlyArrayNonEmpty(unsent) ? unsent : claimed, (row) => row.id),
			)
			// Started before the recovery below, which can be slow.
			if (destinationRow.type === "email" && Arr.isReadonlyArrayNonEmpty(unsent))
				yield* Effect.forkScoped(keepDeliveryLease(covered, leaseUntil))
			yield* Effect.forEach(
				claimed,
				(row) => {
					const sent = recorded.get(row.deliveryKey)
					return sent === undefined
						? Effect.void
						: finishLanded(row, destinationRow.type, ledgerResult(sent), {
								attemptedAt: sent.attemptedAt,
								landedAt: sent.sentAt,
								resolveIfLate: sent.resolveIfLate,
							}).pipe(
								isolate("A recorded send could not be finalized", {
									deliveryKey: row.deliveryKey,
								}),
							)
				},
				{ discard: true },
			)
			if (!Arr.isReadonlyArrayNonEmpty(unsent)) return
			// Pages in the digest go out only for incidents still open, and steps only while unacknowledged.
			const staleSteps = yield* stalePages(unsent)
			const sendable = Arr.filter(unsent, (row) => !staleSteps.has(row.id))
			if (Arr.isReadonlyArrayNonEmpty(sendable))
				yield* Ref.set(
					covered,
					Arr.map(sendable, (row) => row.id),
				)
			yield* Effect.forEach(
				Arr.filter(unsent, (row) => staleSteps.has(row.id)),
				(row) =>
					recordDeliveryFailure(row, claimTime, {
						message: staleSteps.get(row.id) ?? "Not sent",
						kind: "incident",
						retryable: false,
					}),
				{ discard: true },
			)
			if (!Arr.isReadonlyArrayNonEmpty(sendable)) return
			yield* Ref.update(processedCount, (count) => Num.sum(count, sendable.length))
			yield* Metric.update(AlertingMetrics.deliveriesAttemptedTotal, sendable.length)
			yield* Effect.annotateCurrentSpan({
				"maple.delivery.destination_id": destinationRow.id,
				"maple.delivery.destination_type": destinationRow.type,
				"maple.delivery.digest_size": sendable.length,
			})
			const leaseStopped = yield* Ref.make(false)
			const send =
				destinationRow.type === "email"
					? sendEmailDigest(destinationRow, sendable, leaseUntil, leaseStopped)
					: sendChatDigest(destinationRow, sendable, claimTime)
			yield* send.pipe(
				Effect.matchEffect({
					// Nothing reached anyone: every row takes its own failed attempt and retry, unless
					// the lease guard stopped the send.
					onFailure: (error) =>
						Effect.flatMap(Ref.get(leaseStopped), (stopped) =>
							stopped
								? leaveToLease(sendable)
								: Effect.forEach(
										sendable,
										(row, index) =>
											recoverDeliveryFailure(row, error, index === 0).pipe(
												isolate("Alert delivery recovery failed", {
													deliveryKey: row.deliveryKey,
												}),
											),
										{ discard: true },
									),
						),
					onSuccess: (result) => finalizeDigest(destinationRow, sendable, claimTime, result),
				}),
				Effect.catchDefect((defect) =>
					Effect.forEach(
						sendable,
						(row) =>
							recoverDeliveryDefect(row, defect).pipe(
								isolate("Alert delivery recovery failed", {
									deliveryKey: row.deliveryKey,
								}),
							),
						{ discard: true },
					),
				),
			)
		}, Effect.scoped)

		const isDigestible = (row: AlertDeliveryEventRow) => destinationFor(row)?.enabled === true
		// Bursts of more than CHAT_DIGEST_THRESHOLD for one enabled chat destination.
		const chatGroups = Arr.filter(
			Record.values(
				Arr.groupBy(
					Arr.filter(
						rows,
						(row) =>
							row.eventType !== "test" &&
							isDigestible(row) &&
							destinationFor(row)?.type === "chat",
					),
					(row) => row.destinationId,
				),
			),
			(group) => group.length > CHAT_DIGEST_THRESHOLD,
		)
		// Bursts of more than EMAIL_DIGEST_THRESHOLD opens and resolves of one rule for one enabled
		// email destination. Escalation steps, reminders and acknowledgements stay their own email,
		// and so does every row of an incident that has one, so its rows keep their queue order.
		const emailDigestible = (row: AlertDeliveryEventRow) =>
			(row.eventType === "trigger" || row.eventType === "resolve") &&
			!Predicate.hasProperty(row.payloadJson, "escalation") &&
			isDigestible(row) &&
			destinationFor(row)?.type === "email"
		const laneKey = (row: AlertDeliveryEventRow) =>
			`${row.destinationId}\u0000${row.incidentId ?? row.id}`
		const individualLanes = new Set(
			Arr.map(
				Arr.filter(rows, (row) => !emailDigestible(row)),
				laneKey,
			),
		)
		const emailGroups = Arr.filter(
			Record.values(
				Arr.groupBy(
					Arr.filter(rows, (row) => emailDigestible(row) && !individualLanes.has(laneKey(row))),
					(row) => `${row.destinationId}\u0000${row.ruleId}`,
				),
			),
			(group): group is Arr.NonEmptyArray<AlertDeliveryEventRow> =>
				group !== undefined && group.length > EMAIL_DIGEST_THRESHOLD,
		)
		const digestGroups = [...chatGroups, ...emailGroups]
		// Each row maps to its digest; the digest goes out where its first row sits in batch order.
		const digestOf = new Map(
			Arr.flatMap(digestGroups, (group) => Arr.map(group, (row) => [row.id, group] as const)),
		)
		// A digest is one lane: its incidents have no row outside it (see `individualLanes`), so
		// the other incidents keep their own lanes and the destination its row concurrency.
		const laneOf = (row: AlertDeliveryEventRow) =>
			digestOf.get(row.id)?.[0].id ?? row.incidentId ?? row.id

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
				Effect.catchDefect((defect) => recoverDeliveryDefect(row, defect)),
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
		yield* repairLatePages().pipe(isolate("Late page repair failed", {}))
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
	 * retrying/queued rows for that destination, or `null` when drained.
	 */
	const processDestinationDeliveries = Effect.fn("AlertsService.processDestinationDeliveries")(function* (
		orgId: OrgId,
		destinationId: AlertDestinationRow["id"],
	) {
		const currentTimeMs = yield* now
		const deadline = Num.sum(currentTimeMs, DELIVERY_DRAIN_BUDGET_MS)
		const scope = { orgId, destinationId }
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
						.where(($) => [
							$.orgId.eq(orgId),
							$.destinationId.eq(destinationId),
							$.status.eq("queued"),
						])
						.orderBy(["scheduledAt", "asc"])
						.limit(1),
				),
			),
			dbExecute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("claimExpiresAt")
						.where(($) => [
							$.orgId.eq(orgId),
							$.destinationId.eq(destinationId),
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
		const nextAtMs =
			nextQueuedAt !== null && nextLeaseAt !== null
				? Num.ReducerMin.combine(nextQueuedAt, nextLeaseAt)
				: (nextQueuedAt ?? nextLeaseAt)
		return { nextAtMs }
	})

	/** Finds distinct `(orgId, destinationId)` pairs with claimable delivery rows right now. */
	const listDueDestinations = Effect.fn("AlertsService.listDueDestinations")(function* () {
		const pruneTimeMs = yield* now
		yield* repairLatePages().pipe(isolate("Late page repair failed", {}))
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
