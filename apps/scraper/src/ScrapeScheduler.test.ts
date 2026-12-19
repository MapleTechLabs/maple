import { assert, describe, it } from "@effect/vitest"
import {
	Number as Num,
	Duration,
	Effect,
	Exit,
	Layer,
	Redacted,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { InternalScrapeTarget, type ScrapeResultReport } from "@maple/domain/http/scraper-internal"
import { ApiClient, ApiRequestError, type ApiClientApi } from "./ApiClient"
import { ScraperEnv, type ScraperEnvConfig } from "./Env"
import { DELIVERY_BLOCKED_BACKOFF, startJitterMs } from "./policy"
import { ResultReporter } from "./ResultReporter"
import { scrapeError, type ScrapeError, type ScrapeFailureReason } from "./ScrapeError"
import { orgScrapePermits, ScrapeScheduler, StartJitter } from "./ScrapeScheduler"
import type { OtlpExportRequest } from "@maple/prometheus-otlp"
import { OtlpIngest } from "./OtlpIngest"
import { Scraper } from "./Scraper"
import { TargetFetcher } from "./TargetFetcher"
import { TargetRegistry } from "./TargetRegistry"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"

const decodeTarget = Schema.decodeUnknownSync(InternalScrapeTarget)

const TARGET_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const TARGET_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const mkTarget = (
	id: string,
	intervalSeconds: number,
	overrides: Partial<{
		orgId: string
		url: string
		scrapeUrl: string
		ingestKey: string
		subTargetKey: string | null
	}> = {},
): InternalScrapeTarget =>
	decodeTarget({
		id,
		orgId: overrides.orgId ?? "org_test",
		name: `target-${Str.slice(0, 4)(id)}`,
		serviceName: null,
		targetType: "prometheus",
		url: overrides.url ?? "https://example.com/metrics",
		scrapeUrl: overrides.scrapeUrl ?? overrides.url ?? "https://example.com/metrics",
		authHeaders: {},
		subTargetKey: overrides.subTargetKey ?? null,
		scrapeIntervalSeconds: intervalSeconds,
		labels: {},
		ingestKey: overrides.ingestKey ?? `maple_pk_${Str.slice(0, 4)(id)}`,
	})

/** Three samples, two exported: the NaN is dropped by the converter. */
const OK_BODY = "a 1\nb 2\nc NaN\n"

const failure = (reason: ScrapeFailureReason, retryAfterMs: number | null = null): ScrapeError =>
	scrapeError({ message: `failed: ${reason}`, reason, retryAfterMs })

const testEnv: ScraperEnvConfig = {
	MAPLE_API_URL: "http://api.test",
	SD_INTERNAL_TOKEN: Redacted.make("token"),
	MAPLE_INGEST_URL: "http://ingest.test",
	SCRAPER_CONCURRENCY: 10,
	SCRAPER_RECONCILE_INTERVAL_SECONDS: 60,
	SCRAPER_OTLP_MAX_DATA_POINTS: 10_000,
	SCRAPER_OTLP_MAX_BODY_BYTES: 4 * 1024 * 1024,
	UPTIME_CONCURRENCY: 20,
	UPTIME_ORG_CONCURRENCY: 4,
	PORT: 0,
}

interface Harness {
	/** Returned by the stubbed target list; mutate to simulate API changes. */
	targets: Array<InternalScrapeTarget>
	/** Every target fetched, as it was at fetch time. */
	readonly scraped: Array<InternalScrapeTarget>
	/** Every export handed to ingest. */
	readonly sent: Array<{ ingestKey: string; request: OtlpExportRequest }>
	readonly reported: Array<ScrapeResultReport>
	scrapeImpl: (target: InternalScrapeTarget) => Effect.Effect<string, ScrapeError>
	sendImpl: () => Effect.Effect<void, ScrapeError>
	listImpl: () => Effect.Effect<ReadonlyArray<InternalScrapeTarget>, ApiRequestError>
}

const makeHarness = (targets: Array<InternalScrapeTarget>): Harness => {
	const harness: Harness = {
		targets,
		scraped: [],
		sent: [],
		reported: [],
		scrapeImpl: () => Effect.succeed(OK_BODY),
		sendImpl: () => Effect.void,
		listImpl: () => Effect.sync(() => [...harness.targets]),
	}
	return harness
}

const scrapesOf = (harness: Harness, id: string, subTargetKey: string | null = null) =>
	Arr.filter(harness.scraped, (t) => t.id === id && t.subTargetKey === subTargetKey).length

/** Real registry, scraper and reporter over a stubbed API, fetcher and ingest. Jitter is zeroed unless asked for. */
const harnessLayer = (harness: Harness, options: { readonly realJitter?: boolean } = {}) => {
	const api: ApiClientApi = {
		listTargets: Effect.suspend(() => harness.listImpl()),
		reportResults: (results) => Effect.sync(() => void harness.reported.push(...results)),
		listUptimeTargets: Effect.succeed([]),
		reportUptimeResults: () => Effect.void,
	}
	const fetcher = Layer.succeed(TargetFetcher, {
		fetch: (target) =>
			Effect.suspend(() => {
				harness.scraped.push(target)
				return harness.scrapeImpl(target)
			}),
	})
	const ingest = Layer.succeed(OtlpIngest, {
		send: (ingestKey, request) =>
			Effect.suspend(() => {
				harness.sent.push({ ingestKey, request })
				return harness.sendImpl()
			}),
	})
	return ScrapeScheduler.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				TargetRegistry.layer,
				ResultReporter.layer,
				Scraper.layer.pipe(Layer.provide(Layer.mergeAll(fetcher, ingest))),
			),
		),
		Layer.provide(Layer.mergeAll(Layer.succeed(ApiClient, api), Layer.succeed(ScraperEnv, testEnv))),
		Layer.provide(options.realJitter ? Layer.empty : Layer.succeed(StartJitter, () => 0)),
	)
}

const startScheduler = Effect.gen(function* () {
	const scheduler = yield* ScrapeScheduler
	yield* Effect.forkChild(scheduler.run)
	yield* TestClock.adjust(Duration.millis(0))
	return scheduler
})

describe("ScrapeScheduler", () => {
	describe("backoff", () => {
		for (const reason of ["rate_limited", "auth_failed", "target_error", "target_rejected"] as const) {
			it.effect(`escalates exponentially on ${reason}`, () =>
				Effect.gen(function* () {
					const harness = makeHarness([mkTarget(TARGET_A, 10)])
					harness.scrapeImpl = () => Effect.fail(failure(reason))
					yield* startScheduler.pipe(Effect.provide(harnessLayer(harness)))
					yield* TestClock.adjust(Duration.seconds(60))

					// t=0, 10, 30 (next is t=70). A fixed interval would have fired 7 times.
					assert.strictEqual(scrapesOf(harness, TARGET_A), 3)
				}),
			)
		}

		it.effect("never closes a dead target's scrape as an error, yet reports each failure", () =>
			Effect.gen(function* () {
				const tracer = makeCapturingTracer()
				const harness = makeHarness([mkTarget(TARGET_A, 10)])
				harness.scrapeImpl = () => Effect.fail(failure("target_rejected"))
				yield* startScheduler.pipe(Effect.provide(Layer.merge(harnessLayer(harness), tracer.layer)))
				yield* TestClock.adjust(Duration.seconds(60))

				const spans = endedSpansNamed(tracer.ended, "scraper.scrape_target")
				assert.deepStrictEqual(
					Arr.map(spans, (span) => Exit.isFailure(span.exit)),
					[false, false, false],
				)
				// Every failure is still reported, so the target shows its error.
				assert.lengthOf(
					Arr.filter(harness.reported, (report) => report.error !== null),
					3,
				)
			}),
		)

		it.effect("parks a billing-blocked target for an hour, then resumes its cadence", () =>
			Effect.gen(function* () {
				const harness = makeHarness([mkTarget(TARGET_A, 10)])
				let blocked = true
				harness.sendImpl = () => (blocked ? Effect.fail(failure("delivery_blocked")) : Effect.void)
				yield* startScheduler.pipe(Effect.provide(harnessLayer(harness)))

				yield* TestClock.adjust(Duration.minutes(59))
				assert.strictEqual(scrapesOf(harness, TARGET_A), 1)

				blocked = false
				yield* TestClock.adjust(Duration.minutes(1))
				assert.strictEqual(scrapesOf(harness, TARGET_A), 2)
				yield* TestClock.adjust(Duration.seconds(30))
				assert.strictEqual(scrapesOf(harness, TARGET_A), 5)
				assert.isAbove(Duration.toMillis(DELIVERY_BLOCKED_BACKOFF), 0)
			}),
		)
	})

	describe("fair share", () => {
		// More slow targets in one org than the whole pool has permits.
		const busyOrgTargets = Arr.makeBy(12, (n) =>
			mkTarget(`aaaaaaaa-aaaa-4aaa-8aaa-${Str.padStart(12, "0")(String(n))}`, 10, {
				orgId: "org_busy",
			}),
		)
		const quietTarget = mkTarget(TARGET_B, 10, { orgId: "org_quiet" })

		it.effect("one org's slow targets leave permits for another org", () =>
			Effect.gen(function* () {
				const harness = makeHarness([...busyOrgTargets, quietTarget])
				let inFlight = 0
				let peak = 0
				harness.scrapeImpl = (target) =>
					target.orgId === "org_busy"
						? Effect.acquireUseRelease(
								Effect.sync(() => {
									inFlight += 1
									peak = Num.ReducerMax.combine(peak, inFlight)
								}),
								() => Effect.as(Effect.sleep(Duration.seconds(9)), OK_BODY),
								() => Effect.sync(() => void (inFlight -= 1)),
							)
						: Effect.succeed(OK_BODY)
				yield* startScheduler.pipe(Effect.provide(harnessLayer(harness)))

				// Queued behind twelve 9s scrapes on one shared pool, it would wait until t=9.
				assert.strictEqual(scrapesOf(harness, TARGET_B), 1)
				yield* TestClock.adjust(Duration.seconds(30))
				assert.strictEqual(peak, orgScrapePermits(testEnv.SCRAPER_CONCURRENCY))
				// t=0, 10, 20, 30: its cadence holds while the busy org stays capped.
				assert.strictEqual(scrapesOf(harness, TARGET_B), 4)
			}),
		)
	})

	describe("reconcile", () => {
		// PlanetScale discovery once returned many rows collapsing to one key; a
		// loop per row leaked fibers and multiplied the scrape rate every reconcile.
		it.effect("collapses duplicate (id, subTargetKey) rows to a single loop", () =>
			Effect.gen(function* () {
				const dup = () => mkTarget(TARGET_A, 60, { subTargetKey: "metrics.psdb.cloud" })
				const harness = makeHarness([dup(), dup(), dup()])
				yield* startScheduler.pipe(Effect.provide(harnessLayer(harness, { realJitter: true })))

				const windowMs = 125_000
				const jitter = startJitterMs(TARGET_A, 60_000)
				yield* TestClock.adjust(Duration.millis(windowMs))
				assert.strictEqual(
					scrapesOf(harness, TARGET_A, "metrics.psdb.cloud"),
					Math.floor((windowMs - jitter) / 60_000) + 1,
				)
			}),
		)
	})
})
