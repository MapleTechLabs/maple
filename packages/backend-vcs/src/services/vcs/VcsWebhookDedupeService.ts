import { createHash } from "node:crypto"
import type { VcsProviderId } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { VcsWebhookDeliveries } from "@maple/db/tables"
import { Number as Num, Array as Arr, Clock, Context, Effect, Layer, String as Str } from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"

// GitHub signs only the body and has no signed timestamp, so replays are stopped by
// remembering enqueued deliveries for 24h.
export const VCS_WEBHOOK_DEDUPE_TTL_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1_000)

/** Bounded delete batch size for the hourly sweep, mirroring `runPlanetScaleEventRetention`. */
const RETENTION_BATCH_LIMIT = 5_000

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex")

export interface VcsWebhookDelivery {
	readonly rawBody: string
	/** Set for audit events only, whose stored identity is this id: a second row for each CI event doubles the table. */
	readonly auditDeliveryId?: string | undefined
}

// `body:<sha256>` stops replays, a swapped delivery header included; `delivery:<sha256>` keeps two
// audit events from being stored under one id.
export const vcsWebhookDeliveryKeys = (delivery: VcsWebhookDelivery): ReadonlyArray<string> => {
	const bodyKey = `body:${sha256Hex(delivery.rawBody)}`
	const deliveryId = Str.trim(delivery.auditDeliveryId ?? "")
	return deliveryId.length > 0 ? [bodyKey, `delivery:${sha256Hex(deliveryId)}`] : [bodyKey]
}

export type VcsWebhookClaimResult =
	| { readonly _tag: "fresh"; readonly keys: ReadonlyArray<string> }
	| { readonly _tag: "duplicate" }

// How long a claim holds before its enqueue is confirmed: a crash between claim and enqueue
// blocks a redelivery for at most this long.
export const VCS_WEBHOOK_CLAIM_LEASE_MS = Num.multiply(Num.multiply(5, 60), 1_000)

export interface VcsWebhookDedupeServiceApi {
	readonly pruneExpired: Effect.Effect<void, DatabaseError>
	/** Atomically claims every key of a delivery on a short lease; `"duplicate"` if any is held. */
	readonly claim: (
		provider: VcsProviderId,
		delivery: VcsWebhookDelivery,
	) => Effect.Effect<VcsWebhookClaimResult, DatabaseError>
	/** Extends a claim to the full TTL once the delivery's jobs were enqueued. */
	readonly confirm: (
		provider: VcsProviderId,
		keys: ReadonlyArray<string>,
	) => Effect.Effect<void, DatabaseError>
	/** Drops a claim so the delivery can be sent again (failed enqueue, exhausted job). */
	readonly release: (
		provider: VcsProviderId,
		keys: ReadonlyArray<string>,
	) => Effect.Effect<void, DatabaseError>
}

export class VcsWebhookDedupeService extends Context.Service<
	VcsWebhookDedupeService,
	VcsWebhookDedupeServiceApi
>()("@maple/backend/services/vcs/VcsWebhookDedupeService", {
	make: Effect.gen(function* () {
		const database = yield* Database

		const deleteKeys = (provider: VcsProviderId, keys: ReadonlyArray<string>) =>
			keys.length === 0
				? Effect.void
				: database
						.execute((db) =>
							db.run(
								PG.deleteFrom(VcsWebhookDeliveries).where(($) => [
									$.provider.eq(provider),
									$.deliveryKey.in_(...keys),
								]),
							),
						)
						.pipe(Effect.asVoid)

		const claim: VcsWebhookDedupeServiceApi["claim"] = Effect.fn("VcsWebhookDedupeService.claim")(
			function* (provider, delivery) {
				const keys = vcsWebhookDeliveryKeys(delivery)
				const now = yield* Clock.currentTimeMillis
				const expiresAt = Num.sum(now, VCS_WEBHOOK_CLAIM_LEASE_MS)
				// An expired row is taken over; a live one keeps its lease and is not returned.
				const claimed = yield* database.execute((db) =>
					db.run(
						PG.insertInto(VcsWebhookDeliveries)
							.values(Arr.map(keys, (deliveryKey) => ({ provider, deliveryKey, expiresAt })))
							.onConflictDoUpdate({
								target: ["provider", "deliveryKey"],
								set: { expiresAt },
								where: (existing) => existing.expiresAt.lt(now),
							})
							.returning("deliveryKey"),
					),
				)
				if (claimed.length === keys.length) {
					return { _tag: "fresh", keys } satisfies VcsWebhookClaimResult
				}
				// Another delivery holds one of the keys: give back the ones this call took.
				yield* deleteKeys(
					provider,
					Arr.map(claimed, (row) => row.deliveryKey),
				)
				return { _tag: "duplicate" } satisfies VcsWebhookClaimResult
			},
		)

		const confirm: VcsWebhookDedupeServiceApi["confirm"] = Effect.fn("VcsWebhookDedupeService.confirm")(
			function* (provider, keys) {
				if (keys.length === 0) return
				const now = yield* Clock.currentTimeMillis
				const expiresAt = Num.sum(now, VCS_WEBHOOK_DEDUPE_TTL_MS)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(VcsWebhookDeliveries)
							.values(Arr.map(keys, (deliveryKey) => ({ provider, deliveryKey, expiresAt })))
							.onConflictDoUpdate({ target: ["provider", "deliveryKey"], set: { expiresAt } }),
					),
				)
			},
		)

		const release: VcsWebhookDedupeServiceApi["release"] = Effect.fn("VcsWebhookDedupeService.release")(
			function* (provider, keys) {
				yield* deleteKeys(provider, keys)
			},
		)

		// Upper bound on batches per tick so one sweep cannot run unbounded.
		const RETENTION_MAX_BATCHES = 20

		const deleteExpiredBatch = (now: number) =>
			database.execute((db) => {
				const expired = PG.from(VcsWebhookDeliveries)
					.select("provider", "deliveryKey")
					.where(($) => [$.expiresAt.lt(now)])
					.orderBy(($) => [[$.expiresAt, "asc"]])
					.limit(RETENTION_BATCH_LIMIT)
				return db
					.run(
						PG.deleteFrom(VcsWebhookDeliveries)
							// Re-checking expiry keeps a row a concurrent confirm just renewed.
							.where(($) => [
								PG.sql.cond`(${$.provider}, ${$.deliveryKey}) IN (${expired})`,
								$.expiresAt.lt(now),
							])
							.returning("deliveryKey"),
					)
					.pipe(Effect.map((rows) => rows.length))
			})

		// Deletes expired rows in batches until a batch comes back short, so the sweep keeps up
		// with the insert rate. Run by the API worker's hourly retention cron.
		const pruneExpired = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const sweep = (batch: number, total: number): Effect.Effect<number, DatabaseError> =>
				deleteExpiredBatch(now).pipe(
					Effect.flatMap((deleted) =>
						deleted < RETENTION_BATCH_LIMIT || Num.increment(batch) >= RETENTION_MAX_BATCHES
							? Effect.succeed(Num.sum(total, deleted))
							: sweep(Num.increment(batch), Num.sum(total, deleted)),
					),
				)
			const deleted = yield* sweep(0, 0)

			yield* Effect.annotateCurrentSpan({
				"maple.vcs.webhook_retention.deleted": deleted,
				"maple.vcs.webhook_retention.outcome": "completed",
			})
			yield* Effect.logInfo("[VCS] webhook delivery retention tick complete").pipe(
				Effect.annotateLogs({ deleted }),
			)
		}).pipe(
			Effect.tapCause((cause) =>
				Effect.annotateCurrentSpan({ "maple.vcs.webhook_retention.outcome": "failed" }).pipe(
					Effect.flatMap(() =>
						Effect.logError("[VCS] webhook delivery retention tick failed").pipe(
							Effect.annotateLogs({ error: String(cause) }),
						),
					),
				),
			),
			Effect.withSpan("VcsWebhookDeliveryRetention.tick"),
		)

		return { claim, confirm, release, pruneExpired } satisfies VcsWebhookDedupeServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

export const runVcsWebhookDeliveryRetention = Effect.flatMap(
	VcsWebhookDedupeService.make,
	(dedupe) => dedupe.pruneExpired,
)
