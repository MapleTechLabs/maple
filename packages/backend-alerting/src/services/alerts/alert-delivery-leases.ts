/**
 * Delivery claim queries, lease heartbeat (`keepDeliveryLease`), lease guard
 * (`withinDeliveryLease`), landed-delivery writes, and incident delivery-timestamp bookkeeping.
 */
import { AlertDeliveryError, type AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDeliveryEvents, type AlertDeliveryEventRow, AlertIncidents } from "@maple/db/tables"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { WithinLease } from "@maple/backend-notifications/delivery/Transport"
import { Array as Arr, Duration, Effect, Number as Num, Record, Ref, Result } from "effect"
import { isolate } from "./alert-service-shared"

export const DELIVERY_LEASE_TTL_MS = 30_000
/** How long before its claim ends a worker stops sending: clock skew between workers, and the abort. */
export const DELIVERY_LEASE_STOP_MARGIN_MS = 5_000

/** What a send that returned records: `skipped` when the destination chose to send nothing. */
type LandedFields = Partial<AlertDeliveryEventRow> & { readonly status: "success" | "skipped" }

type DeliveryDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

export const claimableDeliveryWhere = (
	$: PG.ColumnAccessor<typeof AlertDeliveryEvents.columns>,
	currentTime: number,
) =>
	PG.or(
		PG.and($.status.eq("queued"), $.scheduledAt.lte(currentTime)),
		PG.and($.status.eq("processing"), $.claimExpiresAt.isNotNull(), $.claimExpiresAt.lte(currentTime)),
	)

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
			lastNotifiedAt: PG.greatest($.lastNotifiedAt, PG.typedValue(columns.lastNotifiedAt, claimTime)),
			updatedAt: claimTime,
		}))
		.where(($) => [$.orgId.eq(orgId), $.id.in_(...incidentIds)])
}

export const makeDeliveryLeaseOps = (options: {
	readonly dbExecute: DeliveryDbExecute
	readonly now: Effect.Effect<number>
	readonly workerId: string
}) => {
	const { dbExecute, now, workerId } = options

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
			readonly status: "success" | "failed" | "skipped"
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
	const recordLandedDelivery = (row: AlertDeliveryEventRow, landedAt: number, fields: LandedFields) =>
		finalizeClaimedDelivery(row.id, landedAt, fields).pipe(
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
		fields: LandedFields,
	) =>
		dbExecute((db) =>
			db.run(
				PG.update(AlertDeliveryEvents)
					.set({
						...fields,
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

	return {
		claimDeliveryEvent,
		claimDeliveryEvents,
		finalizeClaimedDelivery,
		recordLandedDelivery,
		recordLandedDeliveries,
		keepDeliveryLease,
		withinDeliveryLease,
		leaveToLease,
		recordIncidentDelivery,
		recordIncidentDeliveries,
	} as const
}

export type DeliveryLeaseOps = ReturnType<typeof makeDeliveryLeaseOps>
