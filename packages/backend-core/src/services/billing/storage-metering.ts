import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { IngestStorageLedger, OrgBillingLinks, StorageBillingRuns } from "@maple/db/tables"
import { BillingCustomerId } from "@maple/domain/http"
import { MAX_RETENTION_DAYS } from "@maple/domain/retention"
import { dailyGbMonths, storageFeatureOf } from "@maple/domain/storage-pricing"
import type { OrgId } from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Config,
	Context,
	DateTime,
	Effect,
	Option,
	Record as Rec,
	Result,
	Schema,
	String as Str,
	Tuple,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { trackFeatureUsageOrFail } from "@maple/backend-core/billing/autumn-tracker"

/**
 * Daily storage billing from `ingest_storage_ledger`: for each completed UTC day, each org's GB
 * still inside its retention period that day, per signal, tracked to that signal's Autumn storage
 * feature (`STORAGE_FEATURE_IDS`) as the day's share of a GB-month. Autumn applies each signal's
 * included GB-months, so the plan's allowance is not worked out here.
 *
 * A ledger row is the bytes Maple received on its day, stored under the period stamped then. It
 * bills from that day for exactly that many days, even though the warehouse expires rows by event
 * time: data received late or early is billed for the period it was stored under, never longer.
 *
 * Rides the API worker's hourly cron; a day bills from `SETTLE_MS` past its end, for
 * `METERING_HOURS`, so the gateway's last flush of the day has landed. Each (org, day)
 * Autumn accepts is recorded in `storage_billing_runs`; any day of the last `BACKFILL_DAYS` without
 * one is billed again, oldest first, under its own idempotency key, so a retry bills once.
 * Orgs on their own ClickHouse have no ledger rows: the gateway records only what Maple stores.
 */
export const METERING_HOURS = 4

/** Time after midnight UTC before the day just ended bills: the gateway flushes every minute. */
export const SETTLE_MS = Num.multiply(Num.multiply(60, 60), 1000)

/** Completed days a failed bill is retried for. */
export const BACKFILL_DAYS = 7

/** Ledger days kept past the longest period and the backfill, so a day still billable stays. */
const PRUNE_LEDGER_AFTER_DAYS = Num.increment(Num.sum(MAX_RETENTION_DAYS, BACKFILL_DAYS))

/** Billing runs kept for reading back what was billed. */
const PRUNE_RUNS_AFTER_DAYS = 90

/** Some days' storage did not reach Autumn; they are billed again on the next tick. */
export class StorageMeteringIncompleteError extends Schema.TaggedError<StorageMeteringIncompleteError>()(
	"@maple/billing/StorageMeteringIncompleteError",
	{ message: Schema.String, failed: Schema.Number },
) {}

export const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
/** Decimal, as the gateway meters and Autumn prices. */
const BYTES_PER_GB = 1_000_000_000
const utcDayStart = (epochMs: number): number => Num.subtract(epochMs, Num.remainder(epochMs, DAY_MS))

/** Postgres sums int8 as numeric, which the driver may hand back as a string. */
const bytesToGb = (bytes: number | string | null): number =>
	Num.divideUnsafe(Number(bytes ?? 0), BYTES_PER_GB)

/**
 * A ledger row still inside its period on the UTC day starting at `dayMs`: a row of ingest day
 * `day` counts on days `day` to `day + retentionDays - 1`, never after.
 */
const keptOn = (
	ledger: { readonly day: PG.SqlTemplateValue; readonly retentionDays: PG.SqlTemplateValue },
	dayMs: number,
) =>
	PG.sql
		.cond`${ledger.day} + ${ledger.retentionDays} * interval '24 hours' > to_timestamp(${Num.divideUnsafe(dayMs, 1000)}::float8)`

const isoDay = (epochMs: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(epochMs))

const usageKey = (orgId: string, signal: string, dayMs: number) =>
	`storage:${orgId}:${signal}:${isoDay(dayMs)}`

const runKey = (orgId: string, dayMs: number) => `${orgId}:${dayMs}`

const daySumKey = (dayMs: number) => `bytes_${dayMs}`

interface Charge {
	readonly orgId: OrgId
	readonly signal: string
	readonly featureId: string
	readonly dayMs: number
	readonly storedGb: number
	readonly value: number
}

/** Drops every org's rows past any billing, so only the hourly tick runs it, never one org's settling. */
const prune = Effect.fnUntraced(function* (db: MapleDb, todayMs: number) {
	const pruned = yield* db.run(
		PG.deleteFrom(IngestStorageLedger)
			.where(($) => [$.day.lt(Num.subtract(todayMs, Num.multiply(PRUNE_LEDGER_AFTER_DAYS, DAY_MS)))])
			.returning("orgId"),
	)
	yield* db.run(
		PG.deleteFrom(StorageBillingRuns).where(($) => [
			$.day.lt(Num.subtract(todayMs, Num.multiply(PRUNE_RUNS_AFTER_DAYS, DAY_MS))),
		]),
	)
	return pruned.length
})

/** Postgres accounting for the storage meter. External charges happen between these operations. */
class StorageBillingLedger extends Context.Service<StorageBillingLedger>()(
	"@maple/backend/services/billing/StorageBillingLedger",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const loadUnbilled = (nowMs: number, only: OrgId | undefined) => {
				const todayMs = utcDayStart(nowMs)
				// Oldest first, ending with the last day settled `SETTLE_MS` ago; today is never billed.
				const lastDayMs = Num.subtract(utcDayStart(Num.subtract(nowMs, SETTLE_MS)), DAY_MS)
				const days = Arr.makeBy(BACKFILL_DAYS, (index) =>
					Num.subtract(
						lastDayMs,
						Num.multiply(Num.subtract(Num.decrement(BACKFILL_DAYS), index), DAY_MS),
					),
				)
				const firstDayMs = days[0] ?? lastDayMs
				return database.execute((db) =>
					Effect.gen(function* () {
						const pruned = only === undefined ? yield* prune(db, todayMs) : 0
						const billed = yield* db.run(
							PG.from(StorageBillingRuns)
								.select(($) => ({ orgId: $.orgId, day: $.day }))
								.where(($) => [
									$.day.gte(firstDayMs),
									...(only === undefined ? [] : [$.orgId.eq(only)]),
								]),
						)
						const alreadyBilled = new Set(Arr.map(billed, (run) => runKey(run.orgId, run.day)))
						// One scan of the rows kept on any day of the window, one sum per day.
						const sums = yield* db.run(
							PG.from(IngestStorageLedger)
								.select(($) =>
									Object.assign(
										{ orgId: $.orgId, signal: $.signal },
										Rec.fromEntries(
											Arr.map(days, (dayMs) =>
												Tuple.make(
													daySumKey(dayMs),
													// Only bytes received by the end of the billed day.
													PG.sumIf(
														$.bytes,
														PG.and($.day.lte(dayMs), keptOn($, dayMs)),
													),
												),
											),
										),
									),
								)
								.where(($) => [
									$.day.lte(lastDayMs),
									keptOn($, firstDayMs),
									...(only === undefined ? [] : [$.orgId.eq(only)]),
								])
								.groupBy("orgId", "signal"),
						)
						// Oldest day first, skipping each (org, day) already billed.
						const stored = Arr.flatMap(days, (dayMs) =>
							Arr.flatMap(sums, (row) =>
								alreadyBilled.has(runKey(row.orgId, dayMs))
									? []
									: [
											{
												orgId: row.orgId,
												signal: row.signal,
												dayMs,
												bytes: row[daySumKey(dayMs)] ?? null,
											},
										],
							),
						)
						const orgIds = Arr.dedupe(Arr.map(stored, (row) => row.orgId))
						const links = Arr.isArrayNonEmpty(orgIds)
							? yield* db.run(
									PG.from(OrgBillingLinks)
										.select(($) => ({
											orgId: $.orgId,
											billingOrgId: $.billingOrgId,
											createdAt: $.createdAt,
										}))
										.where(($) => [PG.inList($.orgId, orgIds)]),
								)
							: []
						return { firstDayMs, lastDayMs, stored, links, pruned }
					}),
				)
			}
			const recordCompleted = (
				completedDays: Arr.NonEmptyReadonlyArray<Arr.NonEmptyReadonlyArray<Charge>>,
			) =>
				database.execute((db) =>
					db.run(
						PG.insertInto(StorageBillingRuns)
							.values(
								Arr.map(completedDays, ([first, ...rest]) => ({
									orgId: first.orgId,
									day: first.dayMs,
									gbMonths: Arr.reduce(rest, first.value, (sum, charge) =>
										Num.sum(sum, charge.value),
									),
								})),
							)
							.onConflictDoNothing(),
					),
				)
			return { loadUnbilled, recordCompleted }
		}),
	},
) {}

/**
 * Bills every completed UTC day of the last `BACKFILL_DAYS` before `nowMs` that an org has not
 * been billed for, and prunes rows nothing bills any more. With `only`, bills that org alone.
 */
export const meterStorage = Effect.fn("StorageMetering.meter")(function* (nowMs: number, only?: OrgId) {
	const ledger = yield* StorageBillingLedger.make
	const { firstDayMs, lastDayMs, stored, links, pruned } = yield* ledger.loadUnbilled(nowMs, only)

	const linkOf = new Map(Arr.map(links, (link) => [link.orgId, link] as const))
	// A member bills to its billing org's customer, as its ingest does, from the first whole day it
	// is linked: usage from before the link stays with its own customer (docs/billing-orgs.md).
	const payerOf = (charge: Charge): string => {
		const link = linkOf.get(charge.orgId)
		return link !== undefined && link.createdAt <= charge.dayMs ? link.billingOrgId : charge.orgId
	}
	const charges = Arr.flatMap(stored, (row): ReadonlyArray<Charge> => {
		const storedGb = bytesToGb(row.bytes)
		const featureId = storageFeatureOf(row.signal)
		return storedGb > 0 && featureId !== undefined
			? [
					{
						orgId: row.orgId,
						signal: row.signal,
						featureId,
						dayMs: row.dayMs,
						storedGb,
						value: dailyGbMonths(storedGb, row.dayMs),
					},
				]
			: []
	})

	// The backlog is sent in day order.
	const results = yield* Effect.forEach(
		charges,
		(charge) =>
			trackFeatureUsageOrFail({
				customerId: BillingCustomerId.make(payerOf(charge)),
				featureId: charge.featureId,
				value: charge.value,
				idempotencyKey: usageKey(charge.orgId, charge.signal, charge.dayMs),
			}).pipe(
				Effect.map((outcome) => ({ charge, outcome })),
				Effect.tapError((error) =>
					Effect.logError("[billing] storage day not billed").pipe(
						Effect.annotateLogs({
							orgId: charge.orgId,
							signal: charge.signal,
							day: isoDay(charge.dayMs),
							error: error.message,
						}),
					),
				),
				Effect.result,
			),
		{ concurrency: 8 },
	)
	const sent = Arr.flatMap(results, (result) => (Result.isSuccess(result) ? [result.success] : []))
	const accepted = Arr.flatMap(sent, ({ charge, outcome }) => (outcome === "accepted" ? [charge] : []))
	// A day is recorded once every signal it stored was accepted; the rest go again next tick,
	// and Autumn answers the signals it already counted with 409 under their keys.
	const acceptedCharges = new Set(accepted)
	const notAccepted = new Set(
		Arr.flatMap(charges, (charge) =>
			acceptedCharges.has(charge) ? [] : [runKey(charge.orgId, charge.dayMs)],
		),
	)
	const completedDays = Rec.values(
		Arr.groupBy(
			Arr.filter(accepted, (charge) => !notAccepted.has(runKey(charge.orgId, charge.dayMs))),
			(charge) => runKey(charge.orgId, charge.dayMs),
		),
	)
	const failed = Num.subtract(results.length, sent.length)
	// No Autumn key, or the default org: nothing was billed, so no run is recorded for it.
	const unmetered = Num.subtract(sent.length, accepted.length)
	if (unmetered > 0) {
		yield* Effect.logError("[billing] storage not metered: no Autumn key, or the default org").pipe(
			Effect.annotateLogs({ unmetered }),
		)
	}

	// A run lost here is billed again next tick under the same key, which Autumn answers with 409.
	if (Arr.isArrayNonEmpty(completedDays)) yield* ledger.recordCompleted(completedDays)

	const storedGbTotal = Arr.reduce(accepted, 0, (sum, charge) => Num.sum(sum, charge.storedGb))
	yield* Effect.annotateCurrentSpan({
		"maple.storage_metering.from_day": isoDay(firstDayMs),
		"maple.storage_metering.to_day": isoDay(lastDayMs),
		"maple.storage_metering.charges": charges.length,
		"maple.storage_metering.failed": failed,
		"maple.storage_metering.unmetered": unmetered,
		"maple.storage_metering.stored_gb": storedGbTotal,
		"maple.storage_metering.pruned_rows": pruned,
	})
	return { charges: accepted.length, failed, unmetered, storedGb: storedGbTotal, pruned }
})

/** A PR preview's orgs do not exist in Autumn. Only a named preview is skipped, so an unset environment still bills. */
const isPreviewDeployment = Config.option(Config.String("MAPLE_ENVIRONMENT")).pipe(
	Effect.map(Option.exists(Str.startsWith("pr-"))),
	Effect.orElseSucceed(() => false),
)

/**
 * Bills a member's completed days to its billing org before the link goes: links keep no history,
 * so a day billed after it goes to the member, as a day not settled yet does (`SETTLE_MS`): billed
 * now, it would miss the gateway's last flush for good. Fails when Autumn does not accept a day.
 */
export const settleMemberStorage = Effect.fn("StorageMetering.settleMember")(function* (orgId: OrgId) {
	yield* Effect.annotateCurrentSpan({ orgId })
	if (yield* isPreviewDeployment) return
	const nowMs = yield* Clock.currentTimeMillis
	const { failed } = yield* meterStorage(nowMs, orgId)
	if (failed > 0) {
		return yield* new StorageMeteringIncompleteError({
			message: `${failed} storage charges did not reach Autumn`,
			failed,
		})
	}
})

/** The hourly tick: bills for `METERING_HOURS` from `SETTLE_MS` past midnight UTC, else does nothing. */
export const runStorageMetering = Effect.gen(function* () {
	if (yield* isPreviewDeployment) {
		yield* Effect.annotateCurrentSpan({ "maple.storage_metering.outcome": "preview" })
		return
	}
	const nowMs = yield* Clock.currentTimeMillis
	const sinceMidnightMs = Num.subtract(nowMs, utcDayStart(nowMs))
	if (
		sinceMidnightMs < SETTLE_MS ||
		sinceMidnightMs >=
			Num.sum(SETTLE_MS, Num.multiply(Num.multiply(Num.multiply(METERING_HOURS, 60), 60), 1000))
	) {
		yield* Effect.annotateCurrentSpan({ "maple.storage_metering.outcome": "skipped" })
		return
	}
	const { charges, failed, storedGb } = yield* meterStorage(nowMs)
	if (failed > 0) {
		return yield* new StorageMeteringIncompleteError({
			message: `${failed} storage charges did not reach Autumn`,
			failed,
		})
	}
	yield* Effect.annotateCurrentSpan({ "maple.storage_metering.outcome": "completed" })
	yield* Effect.logInfo("[billing] storage metering tick complete").pipe(
		Effect.annotateLogs({ charges, storedGb }),
	)
}).pipe(
	// tapCause lets the cause propagate so `withSpan` marks the tick as Error.
	Effect.tapCause((cause) =>
		Effect.annotateCurrentSpan({ "maple.storage_metering.outcome": "failed" }).pipe(
			Effect.flatMap(() =>
				Effect.logError("[billing] storage metering tick failed").pipe(
					Effect.annotateLogs({ error: String(cause) }),
				),
			),
		),
	),
	Effect.withSpan("StorageMetering.tick"),
)
