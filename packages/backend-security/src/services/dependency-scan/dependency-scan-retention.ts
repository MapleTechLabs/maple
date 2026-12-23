import { Number as Num, Clock, Duration, Effect } from "effect"
import {
	DependencyScanStore,
	type DependencyScanPersistenceError,
	type DependencyScanStoreApi,
} from "./DependencyScanStore"

/** How long a scan outlives the newer branch scan that replaced it. */
export const DEPENDENCY_SCAN_RETENTION = Duration.days(7)
const SCAN_BATCH = 500
const BATCHES_PER_TICK = 20

const sweep = (
	store: DependencyScanStoreApi,
	startedBefore: number,
	left: number,
	total: { readonly scans: number; readonly matches: number },
): Effect.Effect<{ readonly scans: number; readonly matches: number }, DependencyScanPersistenceError> =>
	Effect.gen(function* () {
		const batch = yield* store.deleteReplacedScans({ startedBefore, limit: SCAN_BATCH })
		const next = {
			scans: Num.sum(total.scans, batch.scans),
			matches: Num.sum(total.matches, batch.matches),
		}
		return batch.scans < SCAN_BATCH || left <= 1
			? next
			: yield* sweep(store, startedBefore, Num.decrement(left), next)
	})

/** The hourly retention cron's entry: bounded batches, so a backlog drains over several ticks. */
export const runDependencyScanRetention = Effect.gen(function* () {
	const store = yield* DependencyScanStore
	const now = yield* Clock.currentTimeMillis
	const deleted = yield* sweep(
		store,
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
