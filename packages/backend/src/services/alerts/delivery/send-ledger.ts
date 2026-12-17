/**
 * The send ledger: one row per notification a provider accepted, keyed like the delivery's
 * idempotency key (destination and delivery key). A worker writes it right after the provider
 * call returns, apart from the delivery's success write, and reads it under its claim before
 * sending. So when the success write stalls past the lease, the worker that reclaims the row
 * records the send instead of making it again.
 *
 * It narrows the window without closing it: a send whose ledger write fails, stalls past the
 * lease or never runs (the worker dies first) is sent again. That is deliberate: a duplicate
 * alert is better than a lost one, so nothing is written before the send.
 */
import {
	AlertDeliveryEvents,
	AlertDeliverySends,
	ErrorNotificationDeliveries,
	type AlertDeliverySendRow,
} from "@maple/db/tables"
import type { AlertDestinationId, AlertPersistenceError, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Duration, Effect, Number as Num } from "effect"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"
import type { DispatchResult } from "./context"

/**
 * Far longer than any delivery's retries (minutes) or the late page repair (a day). A row whose
 * delivery (an alert delivery or an error notice in the outbox) is still queued or processing is
 * kept past it, so a reclaim can always find it.
 */
export const SEND_LEDGER_RETENTION_MS = Duration.toMillis(Duration.days(7))
const PRUNE_BATCH_LIMIT = 500

type DbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

/** One destination's deliveries: a single delivery, or the rows of one digest. */
export interface LedgerTarget {
	readonly orgId: OrgId
	readonly destinationId: AlertDestinationId
	readonly deliveryKeys: Arr.NonEmptyReadonlyArray<string>
}

/**
 * The sending claim's time, recorded as the delivery's `attemptedAt`, when the send returned, and
 * whether a page that landed after its incident resolved still needs an all-clear.
 */
export interface SendRecord {
	readonly attemptedAt: number
	readonly sentAt: number
	readonly resolveIfLate: boolean
}

export const makeDeliverySendLedger = (dbExecute: DbExecute) => {
	/** The sends already recorded for `target`, by delivery key. */
	const sentFor = (target: LedgerTarget) =>
		dbExecute((db) =>
			db.run(
				PG.from(AlertDeliverySends)
					.select()
					.where(($) => [
						$.orgId.eq(target.orgId),
						$.destinationId.eq(target.destinationId),
						$.deliveryKey.in_(...target.deliveryKeys),
					]),
			),
		).pipe(
			Effect.map(
				(rows): ReadonlyMap<string, AlertDeliverySendRow> =>
					new Map(Arr.map(rows, (row) => [row.deliveryKey, row])),
			),
		)

	/**
	 * Records that the provider accepted these deliveries. Never fails: the send has landed, and a
	 * missing row only means a reclaim sends it again. A deleted destination refuses the row.
	 */
	const recordSent = (target: LedgerTarget, at: SendRecord, result: DispatchResult) =>
		dbExecute((db) =>
			db.run(
				PG.insertInto(AlertDeliverySends)
					.values(
						Arr.map(target.deliveryKeys, (deliveryKey) => ({
							orgId: target.orgId,
							destinationId: target.destinationId,
							deliveryKey,
							attemptedAt: at.attemptedAt,
							sentAt: at.sentAt,
							providerMessage: result.providerMessage,
							providerReference: result.providerReference,
							responseCode: result.responseCode,
							resolveIfLate: at.resolveIfLate,
						})),
					)
					.onConflictDoNothing(),
			),
		).pipe(
			Effect.asVoid,
			Effect.tapError(() => Effect.annotateCurrentSpan("maple.delivery.ledger_written", false)),
			Effect.withSpan("AlertsService.recordSent", {
				attributes: { "maple.delivery.ledger_rows": target.deliveryKeys.length },
			}),
			// Caught outside the span, so a lost row (the double-send window) shows as an Error span.
			Effect.catch((error) =>
				Effect.logWarning("A sent notification could not be written to the send ledger").pipe(
					Effect.annotateLogs({
						destinationId: target.destinationId,
						deliveryKeys: Arr.join(target.deliveryKeys, ","),
						error: error.message,
					}),
				),
			),
		)

	/** Deletes one batch of settled rows older than the retention; returns how many went. */
	const prune = (nowMs: number) =>
		dbExecute((db) => {
			const cutoff = Num.subtract(nowMs, SEND_LEDGER_RETENTION_MS)
			// Aliased so the correlated check below cannot read its own columns as the ledger's.
			const expired = PG.from(AlertDeliverySends, "s")
				.select("orgId", "destinationId", "deliveryKey")
				.where(($) => [
					$.sentAt.lt(cutoff),
					// A delivery still to be worked can be reclaimed: its row is what stops the resend.
					PG.not(
						PG.exists(
							PG.from(AlertDeliveryEvents, "e")
								.select(() => ({ one: PG.lit(1) }))
								.where((e) => [
									e.deliveryKey.eq($.deliveryKey),
									e.orgId.eq($.orgId),
									e.destinationId.eq($.destinationId),
									e.status.in_("queued", "processing"),
								]),
						),
					),
					PG.not(
						PG.exists(
							PG.from(ErrorNotificationDeliveries, "n")
								.select(() => ({ one: PG.lit(1) }))
								.where((n) => [
									n.deliveryKey.eq($.deliveryKey),
									n.orgId.eq($.orgId),
									n.destinationId.eq($.destinationId),
									n.status.in_("queued", "processing"),
								]),
						),
					),
				])
				.orderBy(($) => [[$.sentAt, "asc"]])
				.limit(PRUNE_BATCH_LIMIT)
			return db.run(
				PG.deleteFrom(AlertDeliverySends)
					.where(($) => [
						PG.sql.cond`(${$.orgId}, ${$.destinationId}, ${$.deliveryKey}) IN (${expired})`,
					])
					.returning("deliveryKey"),
			)
		}).pipe(Effect.map((rows) => rows.length))

	return { sentFor, recordSent, prune } as const
}

export type DeliverySendLedger = ReturnType<typeof makeDeliverySendLedger>

/** A recorded send read back as the provider's answer it stands for. */
export const ledgerResult = (row: AlertDeliverySendRow): DispatchResult => ({
	providerMessage: row.providerMessage,
	providerReference: row.providerReference,
	responseCode: row.responseCode,
})
