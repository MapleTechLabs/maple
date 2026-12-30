import type { VercelConnectionRow } from "@maple/db/tables"
import type { IntegrationsPersistenceError } from "@maple/domain/http"
import { Array as Arr, Effect, HashSet, Number as Num } from "effect"
import type { HttpClient } from "effect/http"
import { listDeployments, type VercelApiError } from "./api"
import type { makeVercelInventory } from "./inventory"

const DEPLOYMENT_LOOKBACK_MS = Num.multiply(60, 60_000)
const INITIAL_DEPLOYMENTS_MS = Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60_000)
const DEPLOYMENT_PAGES_PER_TICK = 5
/** Further windows one tick reads after finding the ones before them empty. */
const EMPTY_WINDOWS_PER_TICK = 6

export const makeDeploymentReader = (
	httpClient: HttpClient.HttpClient,
	storeDeployments: ReturnType<typeof makeVercelInventory>["storeDeployments"],
) => {
	/**
	 * Stores the newest deployments, then, when the page cap left older ones unread, the oldest unread
	 * slice that fits it. The watermark only moves up to where everything before it was read, so a
	 * backlog drains a slice per tick.
	 */
	return Effect.fnUntraced(function* (claimed: VercelConnectionRow, token: string, now: number) {
		const watermark = claimed.deploymentsWatermarkAt
		const readUpTo = watermark ?? Num.subtract(now, INITIAL_DEPLOYMENTS_MS)
		const read = (range: { readonly since: number; readonly until?: number }) =>
			listDeployments(httpClient, token, claimed.teamId, range, DEPLOYMENT_PAGES_PER_TICK).pipe(
				Effect.tap((listing) =>
					storeDeployments(claimed.orgId, claimed.teamId, listing.deployments, now),
				),
			)
		const newest = yield* read({
			since: watermark === null ? readUpTo : Num.subtract(watermark, DEPLOYMENT_LOOKBACK_MS),
		})
		const idsOf = (listing: typeof newest) =>
			HashSet.fromIterable(Arr.map(listing.deployments, (d) => d.id))
		const newestAt = Num.ReducerMax.combineAll([
			watermark ?? 0,
			...Arr.map(newest.deployments, (d) => d.createdAt),
		])
		const { unreadBefore } = newest
		if (unreadBefore === null || unreadBefore <= readUpTo) {
			return { watermark: newestAt, upserted: HashSet.size(idsOf(newest)) }
		}
		/** Reads `[from, until)`, narrowed until it fits: a cut-short read tells how much time does. */
		const oldestSlice = (
			from: number,
			until: number,
			seen: HashSet.HashSet<string>,
		): Effect.Effect<
			{ readonly until: number; readonly stored: HashSet.HashSet<string> },
			VercelApiError | IntegrationsPersistenceError
		> =>
			Effect.gen(function* () {
				const slice = yield* read({ since: Num.decrement(from), until })
				const width = Num.subtract(until, from)
				const stored = HashSet.union(seen, idsOf(slice))
				if (slice.unreadBefore === null || width <= 1) {
					return { until, stored }
				}
				const fits = Num.clamp(Num.subtract(until, slice.unreadBefore), {
					minimum: 1,
					maximum: Math.ceil(Num.divideUnsafe(width, 2)),
				})
				return yield* oldestSlice(from, Num.sum(from, fits), stored)
			})
		/** The oldest slice, past windows with nothing in them: each empty one doubles the next. */
		const drain = (from: number, width: number, emptyLeft: number): ReturnType<typeof oldestSlice> =>
			Effect.gen(function* () {
				const slice = yield* oldestSlice(
					from,
					Num.min(unreadBefore, Num.sum(from, width)),
					HashSet.empty(),
				)
				return HashSet.size(slice.stored) > 0 || slice.until === unreadBefore || emptyLeft === 0
					? slice
					: yield* drain(slice.until, Num.multiply(width, 2), Num.decrement(emptyLeft))
			})
		const slice = yield* drain(
			readUpTo,
			Num.max(1, Num.subtract(newestAt, unreadBefore)),
			EMPTY_WINDOWS_PER_TICK,
		)
		yield* Effect.annotateCurrentSpan("maple.vercel.deployments_read_up_to", slice.until)
		return {
			// The slice met the newest pages: nothing is unread.
			watermark: slice.until === unreadBefore ? newestAt : slice.until,
			// One at the edge of both listings counts once.
			upserted: HashSet.size(HashSet.union(idsOf(newest), slice.stored)),
		}
	})
}
