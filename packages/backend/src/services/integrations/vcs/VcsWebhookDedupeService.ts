import { createHash } from "node:crypto"
import type { VcsProviderId } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { VcsWebhookDeliveries } from "@maple/db/tables"
import { Array as Arr, Clock, Context, Effect, Layer, Schema, String as Str } from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"

// GitHub signs only the body and has no signed timestamp, so replays are stopped by
// remembering enqueued deliveries for 24h. Claims are released if enqueue fails.
export const VCS_WEBHOOK_DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000

/** Bounded delete batch size for the hourly sweep, mirroring `runPlanetScaleEventRetention`. */
const RETENTION_BATCH_LIMIT = 5_000

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex")

// `body:<sha256>` stops replays that swap the unsigned delivery header; `delivery:<sha256>`
// stops verbatim replays. Fixed order (body first) keeps concurrent lock order deadlock-free.
export const vcsWebhookDeliveryKeys = (input: {
	readonly deliveryId: string | undefined
	readonly rawBody: string
}): ReadonlyArray<string> => {
	const bodyKey = `body:${sha256Hex(input.rawBody)}`
	const trimmed = input.deliveryId === undefined ? "" : Str.trim(input.deliveryId)
	return trimmed.length > 0 ? [bodyKey, `delivery:${sha256Hex(trimmed)}`] : [bodyKey]
}

class DuplicateDeliveryRollback extends Schema.TaggedError<DuplicateDeliveryRollback>()(
	"@maple/backend/services/vcs/DuplicateDeliveryRollback",
	{},
) {}

export type VcsWebhookClaimResult =
	| { readonly _tag: "claimed"; readonly keys: ReadonlyArray<string> }
	| { readonly _tag: "duplicate" }

export interface VcsWebhookDedupeServiceApi {
	/**
	 * Atomically claim a verified delivery before enqueueing its jobs.
	 * Returns `"duplicate"` if any key for this delivery is already recorded.
	 */
	readonly claim: (
		provider: VcsProviderId,
		input: { readonly deliveryId: string | undefined; readonly rawBody: string },
	) => Effect.Effect<VcsWebhookClaimResult, DatabaseError>
	/**
	 * Release a previously claimed delivery when downstream enqueueing fails so a
	 * subsequent provider redelivery of the same delivery GUID is accepted.
	 */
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

		const claim: VcsWebhookDedupeServiceApi["claim"] = Effect.fn("VcsWebhookDedupeService.claim")(
			function* (provider, input) {
				const keys = vcsWebhookDeliveryKeys(input)
				const now = yield* Clock.currentTimeMillis
				const expiresAt = now + VCS_WEBHOOK_DEDUPE_TTL_MS
				const values = Arr.map(keys, (deliveryKey) => ({
					provider,
					deliveryKey,
					expiresAt,
				}))

				return yield* database
					.execute((db) =>
						db.transaction(
							db
								.run(
									PG.insertInto(VcsWebhookDeliveries)
										.values(values)
										.onConflictDoNothing()
										.returning("deliveryKey"),
								)
								.pipe(
									Effect.flatMap((inserted) =>
										inserted.length < keys.length
											? // Roll back any newly inserted sibling key (e.g. a forged
												// delivery header paired with a replayed signed body).
												Effect.fail(new DuplicateDeliveryRollback())
											: Effect.succeed<VcsWebhookClaimResult>({
													_tag: "claimed",
													keys,
												}),
									),
								),
						),
					)
					.pipe(
						Effect.catchTag("@maple/backend/services/vcs/DuplicateDeliveryRollback", () =>
							Effect.succeed<VcsWebhookClaimResult>({ _tag: "duplicate" }),
						),
					)
			},
		)

		const release: VcsWebhookDedupeServiceApi["release"] = Effect.fn("VcsWebhookDedupeService.release")(
			function* (provider, keys) {
				if (keys.length === 0) return
				yield* database.execute((db) =>
					db.run(
						PG.deleteFrom(VcsWebhookDeliveries).where(($) => [
							$.provider.eq(provider),
							$.deliveryKey.in_(...keys),
						]),
					),
				)
			},
		)

		return { claim, release } satisfies VcsWebhookDedupeServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

// Bounded sweep of expired rows, run by the API worker's hourly retention cron.
export const runVcsWebhookDeliveryRetention = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis
	const database = yield* Database

	const deleted = yield* database.execute((db) => {
		const expired = PG.from(VcsWebhookDeliveries)
			.select("provider", "deliveryKey")
			.where(($) => [$.expiresAt.lt(now)])
			.orderBy(($) => [[$.expiresAt, "asc"]])
			.limit(RETENTION_BATCH_LIMIT)
		return db
			.run(
				PG.deleteFrom(VcsWebhookDeliveries)
					.where(($) => [PG.sql.cond`(${$.provider}, ${$.deliveryKey}) IN (${expired})`])
					.returning("deliveryKey"),
			)
			.pipe(Effect.map((rows) => rows.length))
	})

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
