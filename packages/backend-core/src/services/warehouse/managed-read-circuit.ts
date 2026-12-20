import { EdgeCacheService, sharedAcrossPartitions, type EdgeCacheServiceApi } from "@maple/cache"
import { WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { ManagedReadGuard, type GuardManagedRead } from "@maple/query-engine/execution"
import { Cache, Clock, Effect, Number as Num, Option, Schema, Semaphore } from "effect"

const BUCKET = "alerting-managed-read-outage"
const COOLDOWN_MS = 30_000
const MARKER_TTL_SECONDS = 90
const FAILURE_WINDOW_MS = 10_000
const MIN_ORGS = 3

const isOutage = (error: unknown) =>
	Schema.is(WarehouseUpstreamError)(error) &&
	(error.upstreamStatus === undefined || error.upstreamStatus >= 500)

// Only the probe time crosses invocations, via the colo's edge cache. Never share
// tenant data, I/O or a lock between Worker requests. A cold/failed cache costs
// another lane's detection window. Local protection still works.
const makeCircuit = Effect.fnUntraced(function* (cache: EdgeCacheServiceApi, endpoint: string) {
	const key = encodeURIComponent(endpoint)
	const probeLock = yield* Semaphore.make(1)
	let retryAt: number | undefined
	let lastProbed = Number.NEGATIVE_INFINITY
	let firstFailure = 0
	let failures = new Set<string>()

	// Limit shared reads even during a large fan-out. A later lane may have
	// already probed and extended the pause when this lane reaches its deadline.
	const refresh = yield* Effect.cachedWithTTL(
		cache.rawGet<unknown>(BUCKET, key).pipe(
			Effect.map(Option.getOrUndefined),
			Effect.orElseSucceed(() => undefined),
			Effect.flatMap((marker) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					if (
						typeof marker === "number" &&
						Number.isFinite(marker) &&
						marker > lastProbed &&
						(retryAt === undefined || marker > retryAt) &&
						marker <= Num.sum(now, COOLDOWN_MS) &&
						marker > Num.subtract(now, Num.multiply(MARKER_TTL_SECONDS, 1000))
					) {
						retryAt = marker
						failures = new Set()
					}
				}),
			),
		),
		"10 seconds",
	)

	const open = Effect.fnUntraced(function* () {
		const now = yield* Clock.currentTimeMillis
		retryAt = Num.sum(now, COOLDOWN_MS)
		failures = new Set()
		yield* Effect.annotateCurrentSpan("maple.warehouse.circuit", "opened")
		yield* cache
			.rawPut(BUCKET, key, retryAt, MARKER_TTL_SECONDS)
			.pipe(Effect.timeout("100 millis"), Effect.ignore)
	})

	const close = Effect.fnUntraced(function* (deadline: number, outcome: "recovered" | "inconclusive") {
		// No conditional delete exists. Let the shared marker expire so a stale
		// completion can never remove another lane's newer cooldown.
		lastProbed = deadline
		if (retryAt === deadline) retryAt = undefined
		yield* Effect.annotateCurrentSpan("maple.warehouse.circuit", outcome)
	})

	return <A, E>(orgId: string, pipe: string, run: (probe: boolean) => Effect.Effect<A, E>) =>
		Effect.gen(function* () {
			if (retryAt === undefined || (yield* Clock.currentTimeMillis) >= retryAt) yield* refresh
			if (retryAt !== undefined) {
				// One real read probes per lane. Followers run their own queries after
				// recovery. Interruption releases the permit for the next caller.
				const result = yield* probeLock.withPermit(
					Effect.gen(function* () {
						if (retryAt === undefined) return Option.none<A>()
						if ((yield* Clock.currentTimeMillis) < retryAt) {
							yield* Effect.annotateCurrentSpan("maple.warehouse.circuit", "blocked")
							return yield* new WarehouseUpstreamError({
								pipeName: pipe,
								message: "Managed warehouse reads paused after repeated upstream failures",
							})
						}
						yield* Effect.annotateCurrentSpan("maple.warehouse.circuit", "probe")
						const deadline = retryAt
						return yield* run(true).pipe(
							Effect.tap(() => close(deadline, "recovered")),
							Effect.tapError((error) =>
								isOutage(error) ? open() : close(deadline, "inconclusive"),
							),
							Effect.asSome,
						)
					}),
				)
				if (Option.isSome(result)) return result.value
			}

			// Count terminal failures after normal retries. Ignore completions from
			// before an open transition, even if a probe has since closed the circuit.
			const cohort = failures
			return yield* run(false).pipe(
				Effect.tap(() => Effect.sync(() => cohort.clear())),
				Effect.tapError((error) =>
					Effect.gen(function* () {
						if (!isOutage(error)) return
						const now = yield* Clock.currentTimeMillis
						if (cohort !== failures) return
						if (cohort.size === 0 || Num.subtract(now, firstFailure) >= FAILURE_WINDOW_MS) {
							cohort.clear()
							firstFailure = now
						}
						cohort.add(orgId)
						if (cohort.size >= MIN_ORGS) yield* open()
					}),
				),
			)
		})
})

/** Install once per scheduled lane, outside all per-rule and per-org loops. */
export const withManagedReadCircuit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const edgeCache = yield* EdgeCacheService
		const cache = sharedAcrossPartitions(edgeCache)
		const circuits = yield* Cache.make({
			capacity: 4,
			lookup: (endpoint: string) => makeCircuit(cache, endpoint),
		})
		const guard: GuardManagedRead = (endpoint, orgId, pipe, run) =>
			Cache.get(circuits, endpoint).pipe(Effect.flatMap((check) => check(orgId, pipe, run)))
		return yield* Effect.provideService(effect, ManagedReadGuard, guard)
	})
