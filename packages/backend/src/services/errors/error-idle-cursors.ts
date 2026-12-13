import type { OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorTickStates } from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import { Array as Arr, Cause, DateTime, Effect, Order, Number as Num } from "effect"
import type { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { EdgeCacheService } from "@maple/cache"
import { isOrgWarehouseQuarantined } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import type { makeErrorDatabaseExecute } from "./error-persistence"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import {
	SYSTEM_USER_ID,
	TICK_MINUTE_MS,
	TICK_MAX_WINDOW_MS,
	ERROR_ACTIVE_DISCOVERY_WINDOW_MS,
} from "./error-tick-window"

/** How far behind the cutoff a skipped org's cursor is parked. An error that is
 *  ingested this long after its timestamp is still ahead of the cursor when the
 *  org is scanned again; the price is that many minutes of replay on return. */
const TICK_IDLE_CURSOR_TRAIL_MS = Num.multiply(5, TICK_MINUTE_MS)
const TICK_CURSOR_UPDATE_CHUNK = 500

/** How far back an idle org's errors are still recovered after it went
 *  unobserved (the tick or discovery was down). Older than this, telling a
 *  customer about the error is no longer useful and the cursor skips it. */
const TICK_IDLE_RECOVERY_HORIZON_MS = Num.multiply(Num.multiply(6, 60), TICK_MINUTE_MS)

/** Recovery lookups per tick. They run before the active orgs are scanned and
 *  pile up exactly when the warehouse is coming back, so the rest wait a tick;
 *  an org needs one lookup unless it really has errors to recover. */
const TICK_IDLE_RECOVERY_LOOKUPS = 40
const TICK_IDLE_RECOVERY_LOOKUP_TIMEOUT_MS = 6_000

export const makeAdvanceIdleCursors = (
	dbExecute: ReturnType<typeof makeErrorDatabaseExecute>,
	warehouse: WarehouseQueryService["Service"],
	edgeCache: EdgeCacheService["Service"],
) => {
	// A skipped org's cursor must not freeze: `claimTickWindow` resumes from it,
	// so an org that returns after a quiet month would replay that month five
	// minutes per tick before reaching the errors it has now.
	//
	// The orgs passed here were skipped because this tick's discovery found no
	// error events for them, so their cursor moves forward without a scan. It is
	// parked `TICK_IDLE_CURSOR_TRAIL_MS` short of the cutoff, for errors that
	// arrive late, and moved only once it trails that by a full window: one write
	// per idle org every few minutes.
	//
	// A cursor older than the discovery window was not being moved: the tick or
	// discovery was down, or the row predates this. Whatever errors that stretch
	// holds would otherwise be dropped, so the org's first error minute in it is
	// looked up (one keyed read) and the cursor is set there; the org is returned
	// to be scanned this tick. It hops error to error on later ticks until the
	// lookup finds nothing, and is then parked like any idle org. The lookup
	// reaches back `TICK_IDLE_RECOVERY_HORIZON_MS` at most.
	//
	// An org that is being scanned never comes through here and always replays
	// from its cursor. Callers skip this when discovery failed: the reused set
	// proves nothing about who is idle.
	const advanceIdleCursors = Effect.fn("ErrorsService.advanceIdleCursors")(function* (
		idleOrgs: ReadonlyArray<OrgId>,
		cutoffMs: number,
		nowMs: number,
	) {
		if (idleOrgs.length === 0) return []
		const idle = new Set(idleOrgs)
		const parkedAtMs = Num.subtract(cutoffMs, TICK_IDLE_CURSOR_TRAIL_MS)
		const horizonMs = Num.subtract(cutoffMs, TICK_IDLE_RECOVERY_HORIZON_MS)
		// A lease that has lapsed belongs to a tick that died mid-org. Left in
		// place it would pin the cursor for as long as the org stays idle.
		const unclaimed = ($: PG.ColumnAccessor<typeof ErrorTickStates.columns>) =>
			PG.or($.claimExpiresAt.isNull(), $.claimExpiresAt.lte(nowMs))
		const tickStates = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorTickStates)
					.select("orgId", "processedThrough")
					.where(($) => [
						$.processedThrough.lte(Num.subtract(parkedAtMs, TICK_MAX_WINDOW_MS)),
						unclaimed($),
					]),
			),
		)
		const trailing = Arr.filter(tickStates, (row) => idle.has(row.orgId))

		// `skip locked` for the reason `claimTickWindow` has it: a lapsed lease can
		// still have its apply transaction open, holding the row. Waiting on that
		// lock here would stall the whole tick; the row is picked up next time.
		const moveCursors = (orgIds: ReadonlyArray<OrgId>, toMs: number) =>
			Effect.forEach(
				Arr.chunksOf(orgIds, TICK_CURSOR_UPDATE_CHUNK),
				(chunk) =>
					dbExecute((db) =>
						db.run(
							PG.update(ErrorTickStates)
								.set({
									processedThrough: toMs,
									claimToken: null,
									claimExpiresAt: null,
									updatedAt: nowMs,
								})
								.where(($) => [
									PG.inSubquery(
										$.orgId,
										PG.from(ErrorTickStates)
											.select("orgId")
											.where(($inner) => [
												$inner.orgId.in_(...chunk),
												$inner.processedThrough.lt(toMs),
												unclaimed($inner),
											])
											.forUpdate({ skipLocked: true }),
									),
								]),
						),
					),
				{ discard: true },
			)

		const isObserved = (row: { readonly processedThrough: number }) =>
			row.processedThrough >= Num.subtract(nowMs, ERROR_ACTIVE_DISCOVERY_WINDOW_MS)

		// A quarantined org stays where it is until the quarantine ends, so it is
		// passed over before the cap: counted, it would keep a lookup from an org
		// behind it on every one of those ticks. Probed a cap-sized wave at a time,
		// so the common case is one wave and a wall of quarantined orgs is not
		// read through one by one.
		const probed = yield* Effect.reduce(
			Arr.chunksOf(
				// Most recent first: a short outage gap before rows that are weeks old.
				Arr.sort(
					Arr.filter(trailing, (row) => !isObserved(row)),
					Order.flip(
						Order.mapInput(
							Order.Number,
							(row: (typeof trailing)[number]) => row.processedThrough,
						),
					),
				),
				TICK_IDLE_RECOVERY_LOOKUPS,
			),
			(): ReadonlyArray<(typeof trailing)[number]> => [],
			(found, wave) =>
				found.length >= TICK_IDLE_RECOVERY_LOOKUPS
					? Effect.succeed(found)
					: Effect.forEach(wave, (row) => isOrgWarehouseQuarantined(edgeCache, row.orgId), {
							concurrency: 4,
						}).pipe(
							Effect.map((quarantined) => [
								...found,
								...Arr.filter(wave, (_, index) => !quarantined[index]),
							]),
						),
		)
		const lookups = probed.slice(0, TICK_IDLE_RECOVERY_LOOKUPS)

		// Where each unobserved org's cursor belongs: its first error minute, or
		// the parking point when the stretch is empty. A failed lookup leaves the
		// cursor alone for the next tick.
		const recovered = yield* Effect.forEach(
			lookups,
			(row) =>
				Effect.gen(function* () {
					const cursorMs = row.processedThrough
					const fromMs = Num.max(cursorMs, horizonMs)
					const rows = yield* (
						warehouse
							.compiledQuery(
								systemTenant(row.orgId, SYSTEM_USER_ID),
								CH.compile(CH.errorTickFirstErrorMinuteQuery(), {
									orgId: row.orgId,
									startTime: DateTime.makeUnsafe(fromMs),
									endTime: DateTime.makeUnsafe(cutoffMs),
								}),
								{ profile: "discovery", context: "errorTickFirstErrorMinute" },
							)
							// The executor adds a client buffer and retries on top of the
							// profile's 5s. A slow lookup is retried next tick, not waited on.
							.pipe(Effect.timeout(TICK_IDLE_RECOVERY_LOOKUP_TIMEOUT_MS))
					)
					if (cursorMs < horizonMs) {
						yield* Effect.logInfo("Idle error tick cursor moved past the recovery horizon").pipe(
							Effect.annotateLogs({
								orgId: row.orgId,
								skippedFromMs: cursorMs,
								skippedMs: Num.subtract(horizonMs, cursorMs),
							}),
						)
					}
					const first = rows[0]
					const firstErrorMs = first === undefined ? null : DateTime.toEpochMillis(first.minute)
					return [{ orgId: row.orgId, firstErrorMs }]
				}).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("Idle error tick cursor lookup failed").pipe(
									Effect.annotateLogs({ orgId: row.orgId, error: summarizeCause(cause) }),
									Effect.as([]),
								),
					),
				),
			{ concurrency: 4 },
		).pipe(Effect.map((results) => results.flat()))

		const parked = [
			...Arr.map(Arr.filter(trailing, isObserved), (row) => row.orgId),
			...Arr.map(
				Arr.filter(recovered, (row) => row.firstErrorMs === null),
				(row) => row.orgId,
			),
		]
		yield* moveCursors(parked, parkedAtMs)
		const recovering = Arr.flatMap(recovered, (row) =>
			row.firstErrorMs === null ? [] : [{ orgId: row.orgId, firstErrorMs: row.firstErrorMs }],
		)
		yield* Effect.forEach(recovering, (row) => moveCursors([row.orgId], row.firstErrorMs), {
			discard: true,
		})

		yield* Effect.annotateCurrentSpan({
			"maple.errors.idle_cursors_parked": parked.length,
			"maple.errors.idle_cursors_recovering": recovering.length,
		})
		return Arr.map(recovering, (row) => row.orgId)
	})

	return advanceIdleCursors
}
