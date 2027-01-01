/**
 * Reads each connected Fleet server's activity feed into the audit log: every tick, the
 * activities after the stored cursor, oldest first. A first read starts a week back. The cursor
 * moves per page only once the page is stored, so a failed tick re-reads, and a re-read event
 * writes the same row.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import { FleetConnections, type FleetConnectionRow } from "@maple/db/tables"
import { AuditTrailPersistenceError, IntegrationsPersistenceError } from "@maple/domain/http"
import {
	Number as Num,
	Array as Arr,
	String as Str,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Redacted,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { Env } from "@maple/backend-platform/Env"
import { openSecret, secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { fleetTokenSlot } from "@maple/backend-platform/secret-slots"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import { leaseStillOurs } from "@maple/backend-integrations/lease"
import { type Lease, type LeaseSpec, leaseFree, withLease } from "@maple/backend-integrations/poller"
import { type FleetActivity, fleetActivityToEvent } from "./fleet/activities"
import * as FleetApi from "./fleet/api"
import { fleetServerName } from "@maple/domain/http"

const LEASE_MS = Num.multiply(4, 60_000)
/** How far back a server's first read goes. */
const FIRST_READ_MS = Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60_000)
const PAGE_SIZE = 500
/** Pages stored per server per tick; a backlog longer than this drains over the next ticks. */
const MAX_PAGES = 10
/** How many ids before the cursor each read reaches back. */
const OVERLAP_IDS = 20

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"Fleet audit poll persistence failure",
)

type FleetLease = Lease<
	FleetConnectionRow,
	PG.UpdateSetOf<typeof FleetConnections>,
	IntegrationsPersistenceError
>

export interface FleetAuditServiceApi {
	/** Single-connection poll for the Effect Cluster `IntegrationPollerEntity`. */
	readonly pollConnectionById: (
		connectionId: FleetConnectionRow["id"],
	) => Effect.Effect<{ readonly nextAtMs: number | null }, IntegrationsPersistenceError>
}

/**
 * The gaps still open after a read: the old ones not filled, plus ids skipped between the
 * previous cursor and the new one, kept while a read can still reach them.
 */
export const gapsAfter = (
	gaps: ReadonlySet<number>,
	written: ReadonlyArray<{ readonly id: number }>,
	cursor: number | null,
	next: number | null,
): ReadonlySet<number> => {
	if (next === null) return new Set()
	const seen = new Set(Arr.map(written, (activity) => activity.id))
	// Only ids a later read can still reach are worth remembering. A first read has no cursor:
	// an id below its lowest may still commit, so the whole reach counts.
	// Fleet ids start at 1, so nothing below that is a gap.
	const from = Num.ReducerMax.combine(
		1,
		cursor === null
			? Num.increment(Num.subtract(next, OVERLAP_IDS))
			: Num.ReducerMax.combine(Num.increment(cursor), Num.increment(Num.subtract(next, OVERLAP_IDS))),
	)
	const skipped = from < next ? Arr.range(from, Num.decrement(next)) : []
	return new Set(
		Arr.filter(
			Arr.appendAll(Arr.fromIterable(gaps), skipped),
			(id) => !seen.has(id) && id > Num.subtract(next, OVERLAP_IDS),
		),
	)
}

export class FleetAuditService extends Context.Service<FleetAuditService, FleetAuditServiceApi>()(
	"@maple/backend/services/integrations/FleetAuditService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const httpClient = yield* HttpClient.HttpClient
			const trail = yield* AuditTrailService
			const keyring = yield* secretKeyringFromEnv(
				env,
				(message) => new IntegrationsPersistenceError({ message }),
			)
			const dbExecute = makeDbExecute(database, "FleetAuditService", toPersistenceError)

			const fleetLease = (
				connectionId: string,
			): LeaseSpec<
				FleetConnectionRow,
				PG.UpdateSetOf<typeof FleetConnections>,
				IntegrationsPersistenceError
			> => ({
				leaseMs: LEASE_MS,
				claim: (leaseUntil, now) =>
					dbExecute((db) =>
						db.run(
							PG.update(FleetConnections)
								.set({ leaseUntil, updatedAt: now })
								.where(($) => [
									$.id.eq(connectionId),
									$.authFailedAt.isNull(),
									leaseFree($.leaseUntil, $.holdUntil, now, LEASE_MS),
								])
								.returning(),
						),
					).pipe(Effect.map((rows) => rows[0] ?? null)),
				// Only against the token and server this tick read: a reconnect meanwhile keeps its own state.
				write: (claimed, set) =>
					dbExecute((db) =>
						db.run(
							PG.update(FleetConnections)
								.set(set)
								.where(($) => [
									$.id.eq(claimed.id),
									leaseStillOurs($.leaseUntil, claimed.leaseUntil),
									$.tokenCiphertext.eq(claimed.tokenCiphertext),
								])
								.returning("id"),
						),
					).pipe(Effect.map((rows) => rows.length > 0)),
				release: (holdUntil, now) => ({ leaseUntil: null, holdUntil, updatedAt: now }),
				releaseWrite: (claimed, set) =>
					dbExecute((db) =>
						db.run(
							PG.update(FleetConnections)
								.set(set)
								.where(($) => [
									$.id.eq(claimed.id),
									leaseStillOurs($.leaseUntil, claimed.leaseUntil),
								])
								.returning("id"),
						),
					).pipe(Effect.map((rows) => rows.length > 0)),
			})

			const openToken = (row: FleetConnectionRow) =>
				openSecret(
					keyring,
					fleetTokenSlot,
					{ orgId: row.orgId, baseUrl: row.baseUrl },
					{ ciphertext: row.tokenCiphertext, iv: row.tokenIv, tag: row.tokenTag },
					(message) => new IntegrationsPersistenceError({ message }),
				)

			/** One newest-first page: its ids above `after`, and whether it reaches back to `after`. */
			const newestPage = (fleet: FleetApi.FleetClient, after: number, page: number) =>
				FleetApi.listActivities(fleet, { perPage: PAGE_SIZE, newestFirst: true, page }).pipe(
					Effect.map((answer) => {
						const found = answer.activities ?? []
						return {
							above: Arr.filter(found, (activity) => activity.id > after),
							reached:
								found.length < PAGE_SIZE ||
								Arr.some(found, (activity) => activity.id <= after),
						}
					}),
				)

			/**
			 * A newest-first page that reaches `after`, by bisection: page `low` lies above it, `high`
			 * reaches it. `high` starts as a bound that is exact when ids have no holes, so it is tried first.
			 */
			const pageReaching = (
				fleet: FleetApi.FleetClient,
				after: number,
				low: number,
				high: number,
				probe: number,
			): Effect.Effect<number, FleetApi.FleetApiError> =>
				Effect.gen(function* () {
					const { above, reached } = yield* newestPage(fleet, after, probe)
					if (reached && above.length > 0) return probe
					const [nextLow, nextHigh] = reached ? [low, probe] : [probe, high]
					return Num.subtract(nextHigh, nextLow) <= 1
						? nextHigh
						: yield* pageReaching(
								fleet,
								after,
								nextLow,
								nextHigh,
								Math.floor(Num.divideUnsafe(Num.sum(nextLow, nextHigh), 2)),
							)
				})

			/**
			 * Pages back from `page` until `after`: the ids above it, oldest first. Nothing when `last`
			 * comes first, since ids below an unread range must never move the cursor over it.
			 */
			const backTo = (
				fleet: FleetApi.FleetClient,
				after: number,
				page: number,
				last: number,
				acc: ReadonlyArray<FleetActivity>,
			): Effect.Effect<ReadonlyArray<FleetActivity>, FleetApi.FleetApiError> =>
				Effect.gen(function* () {
					const { above, reached } = yield* newestPage(fleet, after, page)
					const all = Arr.appendAll(acc, above)
					if (reached) return Arr.reverse(all)
					if (page < last) return yield* backTo(fleet, after, Num.increment(page), last, all)
					yield* Effect.logWarning("Fleet activity moved while it was read; retrying next tick")
					return []
				})

			/** The oldest {@link MAX_PAGES} pages or so of what follows `after`, on a server that ignores it. */
			const followingAfter = Effect.fnUntraced(function* (fleet: FleetApi.FleetClient, after: number) {
				const { above, reached } = yield* newestPage(fleet, after, 0)
				if (reached) return Arr.reverse(above)
				// Ids are distinct whole numbers, so at most this many full pages lie above `after`.
				const newest = Num.ReducerMax.combineAll(Arr.map(above, (activity) => activity.id))
				const bound = Math.floor(Num.divideUnsafe(Num.subtract(newest, after), PAGE_SIZE))
				const deepest = bound < MAX_PAGES ? bound : yield* pageReaching(fleet, after, 0, bound, bound)
				const start = Num.increment(Num.subtract(deepest, MAX_PAGES))
				// One page further than expected: new activities push the older ones down meanwhile.
				return start <= 1
					? yield* backTo(fleet, after, 1, Num.increment(deepest), above)
					: yield* backTo(fleet, after, start, Num.increment(deepest), [])
			})

			/** Pages after the cursor until the feed is read or the page cap; stores each page before moving on. */
			const readFeed = Effect.fnUntraced(function* (lease: FleetLease, fleet: FleetApi.FleetClient) {
				const { row, now } = lease
				// Host and path: two servers on one host under different paths keep apart.
				const source = {
					account: fleetServerName(row),
					server: Str.replace(/^https:\/\//, "")(row.baseUrl),
				}
				const since = DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(now, FIRST_READ_MS)))
				const step = (
					cursor: number | null,
					gaps: ReadonlySet<number>,
					pages: number,
					events: number,
				): Effect.Effect<
					number,
					FleetApi.FleetApiError | AuditTrailPersistenceError | IntegrationsPersistenceError
				> =>
					Effect.gen(function* () {
						if (pages >= MAX_PAGES) return events
						// Reaching back over the gaps finds an id that committed after a higher one.
						const after =
							cursor === null
								? null
								: Num.ReducerMax.combine(0, Num.subtract(cursor, OVERLAP_IDS))
						const page = yield* FleetApi.listActivities(fleet, {
							perPage: PAGE_SIZE,
							...(after === null ? { since } : { after }),
						})
						const asked = page.activities ?? []
						// A server that ignores `after` answers from its oldest id again: past a full page
						// that never reaches the cursor, read from the newest end back to the cursor instead.
						const ignoresCursor =
							after !== null &&
							asked.length === PAGE_SIZE &&
							Arr.some(asked, (activity) => activity.id <= after)
						const activities = ignoresCursor ? yield* followingAfter(fleet, after) : asked
						// Each event is written once: new ids, and gaps that have now appeared.
						const fresh = Arr.filter(
							activities,
							(activity) => cursor === null || activity.id > cursor,
						)
						const filled = Arr.filter(activities, (activity) => gaps.has(activity.id))
						const toWrite = Arr.appendAll(filled, fresh)
						if (toWrite.length === 0) return events
						yield* trail.write(
							row.orgId,
							Arr.getSomes(
								Arr.map(toWrite, (activity) => fleetActivityToEvent(activity, source)),
							),
						)
						const next =
							fresh.length === 0
								? cursor
								: Num.ReducerMax.combineAll(Arr.map(fresh, (activity) => activity.id))
						const nextGaps = gapsAfter(gaps, toWrite, cursor, next)
						const ours = yield* lease.write({
							activityCursor: next,
							activityGaps: Arr.fromIterable(nextGaps),
							updatedAt: now,
						})
						// Fleet may leave `meta` out of a cursor read: a full page means there may be more.
						const more = page.meta?.has_next_results === true || asked.length === PAGE_SIZE
						if (!ours || fresh.length === 0 || ignoresCursor || !more)
							return Num.sum(events, toWrite.length)
						return yield* step(
							next,
							nextGaps,
							Num.increment(pages),
							Num.sum(events, toWrite.length),
						)
					})
				return yield* step(row.activityCursor, new Set(row.activityGaps ?? []), 0, 0)
			})

			const pollClaimed = Effect.fn("FleetAuditService.pollServer")(function* (lease: FleetLease) {
				const { row, now } = lease
				yield* Effect.annotateCurrentSpan({ orgId: row.orgId, "maple.fleet.connection_id": row.id })
				const failWith = (message: string, extra: PG.UpdateSetOf<typeof FleetConnections> = {}) =>
					lease
						.write({ lastError: message, lastErrorAt: now, updatedAt: now, ...extra })
						.pipe(Effect.asVoid)

				const token = yield* Effect.result(openToken(row))
				if (token._tag === "Failure")
					return yield* failWith("The stored Fleet token could not be opened. Save it again.")
				const read = yield* Effect.result(
					FleetApi.fleetClient(httpClient, {
						baseUrl: row.baseUrl,
						token: Redacted.make(token.success),
					}).pipe(Effect.flatMap((fleet) => readFeed(lease, fleet))),
				)
				if (read._tag === "Success") {
					yield* Effect.annotateCurrentSpan("maple.fleet.events", read.success)
					yield* lease.write({
						lastSuccessAt: now,
						lastError: null,
						lastErrorAt: null,
						updatedAt: now,
					})
					return
				}
				const failure = read.failure
				yield* Effect.annotateCurrentSpan("maple.fleet.error", failure._tag)
				if (failure._tag !== "@maple/backend/integrations/FleetApiError")
					return yield* failWith(
						"Fleet activity was read but could not be stored. Maple retries next tick.",
					)
				yield* Effect.annotateCurrentSpan("maple.fleet.error_kind", failure.kind)
				switch (failure.kind) {
					// Polling stops until a new token is saved.
					case "unauthorized":
						return yield* failWith(failure.message, { authFailedAt: now })
					case "rate_limited":
						yield* lease.holdFor({
							_tag: "RateLimited",
							message: failure.message,
							retryAfterMs: Num.multiply(failure.retryAfterSeconds ?? 0, 1000),
						})
						return yield* failWith(failure.message)
					default:
						return yield* failWith(failure.message)
				}
			})

			const pollConnectionById = Effect.fn("FleetAuditService.pollConnectionById")(function* (
				connectionId: FleetConnectionRow["id"],
			) {
				const now = yield* Clock.currentTimeMillis
				yield* withLease(fleetLease(connectionId), now, pollClaimed)
				const [row] = yield* dbExecute((db) =>
					db.run(
						PG.from(FleetConnections)
							.select("authFailedAt", "holdUntil")
							.where(($) => [$.id.eq(connectionId)])
							.limit(1),
					),
				)
				if (row === undefined || row.authFailedAt !== null) return { nextAtMs: null }
				const after = yield* Clock.currentTimeMillis
				const cadence = Num.sum(after, Num.multiply(5, 60_000))
				return {
					nextAtMs: row.holdUntil !== null && row.holdUntil > cadence ? row.holdUntil : cadence,
				}
			})

			return { pollConnectionById } satisfies FleetAuditServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(AuditTrailService.layer),
		Layer.provide(FetchHttpClient.layer),
	)
}
