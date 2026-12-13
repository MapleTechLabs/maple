import { floor } from "@maple/math"
import {
	Number as Num,
	Clock,
	Context,
	Duration,
	Effect,
	FiberMap,
	Layer,
	Metric,
	Option,
	Ref,
	Result,
	Schedule,
	Semaphore,
	Array as Arr,
} from "effect"
import { ScrapeResultReport, type InternalScrapeTarget } from "@maple/domain/http/scraper-internal"
import { ScraperEnv } from "./Env"
import { activeTargets, scrapeDurationMs, scrapesTotal } from "./Metrics"
import { backoffLogMessage, nextScrapeDelayMs, shouldBackOff, startJitterMs } from "./policy"
import { ResultReporter } from "./ResultReporter"
import { type ScrapePermit, Scraper, type SubTargetScrape } from "./Scraper"
import { type TargetGroup, TargetRegistry, targetKey } from "./TargetRegistry"

export interface SchedulerStats {
	/** `degraded` once the target list has not refreshed for {@link STALE_RECONCILES} intervals. */
	readonly status: "ok" | "degraded"
	readonly activeTargets: number
	readonly lastReconcileAt: number | null
	readonly pendingResults: number
}

export interface ScrapeSchedulerApi {
	/** Reconcile targets on an interval and run one loop per target. Exits only on interruption. */
	readonly run: Effect.Effect<never>
	readonly stats: Effect.Effect<SchedulerStats>
}

const STALE_RECONCILES = 3

/**
 * Scrape permits one org may hold at once out of `total`. All orgs share the
 * scraper's pool, so without this one org's slow targets could hold every
 * permit. A fifth of the pool, and at least 2: 2 at the default of 10.
 */
export const orgScrapePermits = (total: number): number =>
	Num.ReducerMax.combine(2, floor(Num.divideUnsafe(total, 5)))

/** Start offset for a new loop. A reference so tests can pin cadence to t=0. */
export class StartJitter extends Context.Reference<(key: string, baseMs: number) => number>(
	"@maple/scraper/StartJitter",
	{ defaultValue: () => startJitterMs },
) {}

const toReport = (scrape: SubTargetScrape) =>
	new ScrapeResultReport({
		targetId: scrape.target.id,
		subTargetKey: scrape.target.subTargetKey,
		scrapedAt: scrape.scrapedAt,
		durationMs: scrape.durationMs,
		...(Result.isSuccess(scrape.result)
			? {
					error: null,
					samplesScraped: scrape.result.success.samplesScraped,
					samplesPostMetricRelabeling: scrape.result.success.samplesExported,
				}
			: { error: scrape.result.failure.message }),
	})

/** A sub-target in backoff: skipped by its parent's cycles until `notBefore`. */
interface Backoff {
	readonly consecutive: number
	readonly notBefore: number
	/** The URL it failed on; a changed URL is a new endpoint and starts clean. */
	readonly url: string
}

/** Per-parent loop state. Target-side backoff is per sub-target; an ingest block is per parent. */
interface LoopState {
	readonly backoffs: ReadonlyMap<string, Backoff>
	readonly deliveryBackoffs: number
}

const subTargetLog = (target: InternalScrapeTarget) => ({
	targetId: target.id,
	orgId: target.orgId,
	...(target.subTargetKey ? { subTargetKey: target.subTargetKey } : undefined),
})

/**
 * Backoff for the sub-targets a cycle scraped. `delivery_blocked` only ever comes
 * from ingest, so it parks the whole parent instead (see the loop).
 */
const nextBackoffs = (
	current: ReadonlyMap<string, Backoff>,
	group: TargetGroup,
	scrapes: ReadonlyArray<SubTargetScrape>,
	baseMs: number,
	endedAt: number,
): ReadonlyMap<string, Backoff> => {
	const live = new Set(Arr.map(group, targetKey))
	const kept = Arr.filter(Array.from(current), ([key]) => live.has(key))
	const scraped = new Set(Arr.map(scrapes, (scrape) => targetKey(scrape.target)))
	const updated = Arr.flatMap(scrapes, (scrape): ReadonlyArray<readonly [string, Backoff]> => {
		const failure = Result.isFailure(scrape.result) ? scrape.result.failure : null
		if (failure === null || !shouldBackOff(failure) || failure.reason === "delivery_blocked") return []
		const key = targetKey(scrape.target)
		const consecutive = current.get(key)?.consecutive ?? 0
		const delayMs = nextScrapeDelayMs({ baseMs, failure, consecutiveBackoffs: consecutive })
		const backoff = {
			consecutive: Num.increment(consecutive),
			notBefore: Num.sum(endedAt, delayMs),
			url: scrape.target.url,
		}
		return [[key, backoff]]
	})
	return new Map([...Arr.filter(kept, ([key]) => !scraped.has(key)), ...updated])
}

export class ScrapeScheduler extends Context.Service<ScrapeScheduler, ScrapeSchedulerApi>()(
	"@maple/scraper/ScrapeScheduler",
	{
		make: Effect.gen(function* () {
			const env = yield* ScraperEnv
			const registry = yield* TargetRegistry
			const scraper = yield* Scraper
			const reporter = yield* ResultReporter
			const startJitter = yield* StartJitter

			const sharedPermits = yield* Semaphore.make(env.SCRAPER_CONCURRENCY)
			const perOrg = orgScrapePermits(env.SCRAPER_CONCURRENCY)
			const orgPermits = new Map<string, Semaphore.Semaphore>()
			// The org's permit first: a scrape queued behind its own org's cap holds no shared one.
			const permitFor = (orgId: string) =>
				Effect.sync((): ScrapePermit => {
					const org = orgPermits.get(orgId) ?? Semaphore.makeUnsafe(perOrg)
					orgPermits.set(orgId, org)
					return (effect) => org.withPermits(1)(sharedPermits.withPermits(1)(effect))
				})
			const startedAt = yield* Clock.currentTimeMillis
			const activeLoops = yield* Ref.make(0)

			const record = (scrape: SubTargetScrape) =>
				Effect.gen(function* () {
					yield* Metric.update(scrapeDurationMs, scrape.durationMs)
					yield* Metric.update(scrapesTotal, Result.isSuccess(scrape.result) ? "ok" : "error")
					yield* reporter.record(toReport(scrape))
					if (Result.isFailure(scrape.result)) {
						const failure = scrape.result.failure
						yield* Effect.logWarning(
							shouldBackOff(failure) ? backoffLogMessage(failure.reason) : "Scrape failed",
						).pipe(
							Effect.annotateLogs({
								...subTargetLog(scrape.target),
								targetName: scrape.target.name,
								reason: failure.reason,
								error: failure.message,
								retryAfterMs: failure.retryAfterMs,
							}),
						)
					}
				})

			// One cycle per parent: every due sub-target is fetched, and all of them go
			// out as one export. Cadence is start-to-start; a sub-target in backoff sits
			// out cycles until its delay (from cycle end, so Retry-After holds) passes.
			const cycle = (id: string, state: Ref.Ref<LoopState>) =>
				Effect.gen(function* () {
					const latest = yield* registry.get(id)
					if (Option.isNone(latest)) return Option.none<number>()
					const group = latest.value
					const baseMs = Num.multiply(group[0].scrapeIntervalSeconds, 1000)
					const cycleStart = yield* Clock.currentTimeMillis
					const before = yield* Ref.get(state)
					// A backoff earned on another URL neither delays nor quiets the new one.
					const current = new Map(
						Arr.filter(Array.from(before.backoffs), ([key, backoff]) =>
							Arr.some(
								group,
								(target) => targetKey(target) === key && target.url === backoff.url,
							),
						),
					)

					const notBefore = (target: InternalScrapeTarget) =>
						current.get(targetKey(target))?.notBefore ?? 0
					const [firstDue, ...restDue] = Arr.filter(
						group,
						(target) => notBefore(target) <= cycleStart,
					)
					// A parent's sub-targets all belong to its org.
					const permit = yield* permitFor(group[0].orgId)
					const outcome =
						firstDue === undefined
							? { scrapes: [], deliveryFailure: null }
							: yield* scraper.scrapeCycle([firstDue, ...restDue], permit)
					yield* Effect.forEach(outcome.scrapes, record, { discard: true })
					const endedAt = yield* Clock.currentTimeMillis

					const backoffs = nextBackoffs(current, group, outcome.scrapes, baseMs, endedAt)
					const blocked =
						outcome.deliveryFailure !== null && shouldBackOff(outcome.deliveryFailure)
							? outcome.deliveryFailure
							: null
					yield* Ref.set(state, {
						backoffs,
						deliveryBackoffs: blocked === null ? 0 : Num.increment(before.deliveryBackoffs),
					})
					if (blocked !== null) {
						return Option.some(
							Num.sum(
								endedAt,
								nextScrapeDelayMs({
									baseMs,
									failure: blocked,
									consecutiveBackoffs: before.deliveryBackoffs,
								}),
							),
						)
					}
					// A healthy sub-target holds the tick. When all are backing off, wake at the
					// earlier of the tick and the first backoff end, so a branch discovered
					// meanwhile still runs within one interval.
					const nextTick = Num.sum(cycleStart, baseMs)
					const healthy = Arr.some(group, (target) => !backoffs.has(targetKey(target)))
					return Option.some(
						healthy
							? nextTick
							: Num.ReducerMin.combineAll([
									nextTick,
									...Array.from(backoffs.values(), (backoff) => backoff.notBefore),
								]),
					)
				})

			const parentLoop = (id: string, initial: TargetGroup) =>
				Effect.gen(function* () {
					const state = yield* Ref.make<LoopState>({ backoffs: new Map(), deliveryBackoffs: 0 })
					yield* Effect.sleep(
						Duration.millis(
							startJitter(id, Num.multiply(initial[0].scrapeIntervalSeconds, 1000)),
						),
					)
					const step: Effect.Effect<void> = Effect.flatMap(cycle(id, state), (wakeAt) =>
						Option.isNone(wakeAt)
							? Effect.void
							: Effect.flatMap(Clock.currentTimeMillis, (now) =>
									Effect.sleep(
										Duration.millis(
											Num.ReducerMax.combine(0, Num.subtract(wakeAt.value, now)),
										),
									),
								).pipe(Effect.andThen(Effect.suspend(() => step))),
					)
					yield* step
				})

			// One loop per parent target id, reading its sub-targets each cycle, so
			// reconcile only starts loops for new parents and stops loops for gone ones.
			const reconcile = (loops: FiberMap.FiberMap<string>) =>
				Effect.gen(function* () {
					const desired = yield* registry.refresh
					yield* Effect.forEach(
						Array.from(loops, ([key]) => key),
						(key) => (desired.has(key) ? Effect.void : FiberMap.remove(loops, key)),
						{ discard: true },
					)
					// A plain child fork (not FiberMap.run's detached one) so loops inherit
					// the run fiber's clock; the map interrupts on removal.
					yield* Effect.forEach(
						desired,
						([key, group]) =>
							Effect.flatMap(FiberMap.has(loops, key), (running) =>
								running
									? Effect.void
									: Effect.flatMap(Effect.forkChild(parentLoop(key, group)), (fiber) =>
											FiberMap.set(loops, key, fiber),
										),
							),
						{ discard: true },
					)
					const running = yield* FiberMap.size(loops)
					const subTargets = Arr.reduce(Array.from(desired.values()), 0, (total, group) =>
						Num.sum(total, group.length),
					)
					yield* Ref.set(activeLoops, subTargets)
					yield* Metric.update(activeTargets, subTargets)
					yield* Effect.annotateCurrentSpan({
						"maple.scraper.active_targets": subTargets,
						"maple.scraper.active_loops": running,
					})
				}).pipe(
					Effect.withSpan("scraper.reconcile"),
					// A failed list fetch keeps every current loop running untouched.
					Effect.catch((error) =>
						Effect.logWarning("Failed to refresh scrape target list").pipe(
							Effect.annotateLogs({ error: error.message }),
						),
					),
				)

			const run = Effect.scoped(
				Effect.gen(function* () {
					const loops = yield* FiberMap.make<string>()
					yield* Effect.forkChild(reporter.run)
					yield* reconcile(loops).pipe(
						Effect.repeat(
							Schedule.spaced(Duration.seconds(env.SCRAPER_RECONCILE_INTERVAL_SECONDS)),
						),
					)
					return yield* Effect.never
				}),
			)

			const stats = Effect.gen(function* () {
				const lastReconcileAt = yield* registry.lastRefreshAt
				const now = yield* Clock.currentTimeMillis
				const staleAfterMs = Num.multiply(
					Num.multiply(STALE_RECONCILES, env.SCRAPER_RECONCILE_INTERVAL_SECONDS),
					1000,
				)
				return {
					status:
						Num.subtract(now, lastReconcileAt ?? startedAt) > staleAfterMs ? "degraded" : "ok",
					activeTargets: yield* Ref.get(activeLoops),
					lastReconcileAt,
					pendingResults: yield* reporter.pending,
				} satisfies SchedulerStats
			})

			return { run, stats } satisfies ScrapeSchedulerApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
