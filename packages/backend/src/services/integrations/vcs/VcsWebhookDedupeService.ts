import { createHash } from "node:crypto"
import type { VcsProviderId } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { VcsWebhookDeliveries } from "@maple/db/tables"
import { Array as Arr, Clock, Context, Effect, Layer, String as Str } from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"

// GitHub signs only the body and has no signed timestamp, so replays are stopped by
// remembering enqueued deliveries for 24h.
export const VCS_WEBHOOK_DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000

/** Bounded delete batch size for the hourly sweep, mirroring `runPlanetScaleEventRetention`. */
const RETENTION_BATCH_LIMIT = 5_000

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex")

// `body:<sha256>` stops replays that swap the unsigned delivery header; `delivery:<sha256>`
// stops verbatim replays.
export const vcsWebhookDeliveryKeys = (input: {
	readonly deliveryId: string | undefined
	readonly rawBody: string
}): ReadonlyArray<string> => {
	const bodyKey = `body:${sha256Hex(input.rawBody)}`
	const trimmed = input.deliveryId === undefined ? "" : Str.trim(input.deliveryId)
	return trimmed.length > 0 ? [bodyKey, `delivery:${sha256Hex(trimmed)}`] : [bodyKey]
}

export type VcsWebhookCheckResult =
	| { readonly _tag: "fresh"; readonly keys: ReadonlyArray<string> }
	| { readonly _tag: "duplicate" }

export interface VcsWebhookDedupeServiceApi {
	/** Read-only: `"duplicate"` if any unexpired key for this delivery is already recorded. */
	readonly check: (
		provider: VcsProviderId,
		input: { readonly deliveryId: string | undefined; readonly rawBody: string },
	) => Effect.Effect<VcsWebhookCheckResult, DatabaseError>
	/** Record a delivery only after its jobs were enqueued, so a crash never loses one. */
	readonly record: (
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

		const check: VcsWebhookDedupeServiceApi["check"] = Effect.fn("VcsWebhookDedupeService.check")(
			function* (provider, input) {
				const keys = vcsWebhookDeliveryKeys(input)
				const now = yield* Clock.currentTimeMillis
				const seen = yield* database.execute((db) =>
					db.run(
						PG.from(VcsWebhookDeliveries)
							.select("deliveryKey")
							.where(($) => [
								$.provider.eq(provider),
								$.deliveryKey.in_(...keys),
								$.expiresAt.gt(now),
							])
							.limit(1),
					),
				)
				return seen.length > 0
					? ({ _tag: "duplicate" } satisfies VcsWebhookCheckResult)
					: ({ _tag: "fresh", keys } satisfies VcsWebhookCheckResult)
			},
		)

		const record: VcsWebhookDedupeServiceApi["record"] = Effect.fn("VcsWebhookDedupeService.record")(
			function* (provider, keys) {
				if (keys.length === 0) return
				const now = yield* Clock.currentTimeMillis
				const expiresAt = now + VCS_WEBHOOK_DEDUPE_TTL_MS
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(VcsWebhookDeliveries)
							.values(Arr.map(keys, (deliveryKey) => ({ provider, deliveryKey, expiresAt })))
							.onConflictDoUpdate({ target: ["provider", "deliveryKey"], set: { expiresAt } }),
					),
				)
			},
		)

		return { check, record } satisfies VcsWebhookDedupeServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

// Upper bound on batches per tick so one sweep cannot run unbounded.
const RETENTION_MAX_BATCHES = 20

const deleteExpiredBatch = (now: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) => {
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
	})

// Deletes expired rows in batches until a batch comes back short, so the sweep keeps up
// with the insert rate. Run by the API worker's hourly retention cron.
export const runVcsWebhookDeliveryRetention = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis
	const sweep = (batch: number, total: number): Effect.Effect<number, DatabaseError, Database> =>
		deleteExpiredBatch(now).pipe(
			Effect.flatMap((deleted) =>
				deleted < RETENTION_BATCH_LIMIT || batch + 1 >= RETENTION_MAX_BATCHES
					? Effect.succeed(total + deleted)
					: sweep(batch + 1, total + deleted),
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
