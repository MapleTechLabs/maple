import * as PG from "@maple-dev/effect-orm/postgres"
import { DependencyScanMatches, DependencyScans } from "@maple/db/tables"
import { Number as Num, Array as Arr, Clock, Duration, Effect } from "effect"
import { Database, type DatabaseApi, type DatabaseError } from "@maple/backend-platform/DatabaseLive"

/** How long a scan outlives the newer branch scan that replaced it. */
export const DEPENDENCY_SCAN_RETENTION = Duration.days(7)
const SCAN_BATCH = 500
const BATCHES_PER_TICK = 20

/**
 * Deletes scans past the retention, with their matches, once a newer branch scan of the repository
 * completed. Scan and matches go together: a commit still in production then reads as never
 * scanned and is scanned again, instead of reading as having no vulnerabilities.
 */
const deleteBatch = (database: DatabaseApi, cutoff: number) =>
	database.execute((db) =>
		db.transaction(
			Effect.gen(function* () {
				const expired = yield* db.run(
					PG.from(DependencyScans, "s")
						.select("id")
						.where(($) => [
							$.startedAt.lt(cutoff),
							PG.exists(
								PG.from(DependencyScans, "n")
									.select(() => ({ one: PG.lit(1) }))
									.where((n) => [
										n.repositoryId.eq($.repositoryId),
										n.orgId.eq($.orgId),
										n.defaultBranchHead.eq(true),
										n.status.eq("completed"),
										n.startedAt.gt($.startedAt),
									]),
							),
						])
						.orderBy(($) => [[$.startedAt, "asc"]])
						.limit(SCAN_BATCH)
						.crossTenant(),
				)
				if (expired.length === 0) return { scans: 0, matches: 0 }
				const ids = Arr.map(expired, (row) => row.id)
				const matches = yield* db.run(
					PG.deleteFrom(DependencyScanMatches)
						.where(($) => [PG.inList($.scanId, ids)])
						.crossTenant()
						.returning("scanId"),
				)
				yield* db.run(
					PG.deleteFrom(DependencyScans)
						.where(($) => [PG.inList($.id, ids)])
						.crossTenant(),
				)
				return { scans: ids.length, matches: matches.length }
			}),
		),
	)

const sweep = (
	database: DatabaseApi,
	cutoff: number,
	left: number,
	total: { readonly scans: number; readonly matches: number },
): Effect.Effect<{ readonly scans: number; readonly matches: number }, DatabaseError> =>
	Effect.gen(function* () {
		const batch = yield* deleteBatch(database, cutoff)
		const next = {
			scans: Num.sum(total.scans, batch.scans),
			matches: Num.sum(total.matches, batch.matches),
		}
		return batch.scans < SCAN_BATCH || left <= 1
			? next
			: yield* sweep(database, cutoff, Num.decrement(left), next)
	})

/** The hourly retention cron's entry: bounded batches, so a backlog drains over several ticks. */
export const runDependencyScanRetention = Effect.gen(function* () {
	const database = yield* Database
	const now = yield* Clock.currentTimeMillis
	const deleted = yield* sweep(
		database,
		Num.subtract(now, Duration.toMillis(DEPENDENCY_SCAN_RETENTION)),
		BATCHES_PER_TICK,
		{ scans: 0, matches: 0 },
	)
	yield* Effect.annotateCurrentSpan({
		"maple.depscan.retention.scans_deleted": deleted.scans,
		"maple.depscan.retention.matches_deleted": deleted.matches,
	})
}).pipe(
	Effect.tapCause((cause) =>
		Effect.logError("[DependencyScan] retention tick failed").pipe(
			Effect.annotateLogs({ error: String(cause) }),
		),
	),
	Effect.withSpan("DependencyScanRetention.tick"),
)
