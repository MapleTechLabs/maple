import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect, Layer, Redacted, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { UptimeCheckReport, type UptimeProbeTarget } from "@maple/domain/uptime"
import { ApiClient, ApiRequestError } from "./ApiClient"
import { ScraperEnv, type ScraperEnvConfig } from "./Env"
import { UptimeReporter } from "./ResultReporter"
import { StartJitter } from "./ScrapeScheduler"
import { MONITOR_A, MONITOR_B, mkUptimeTarget } from "./testing/uptime"
import { UptimeProber } from "./UptimeProber"
import { UptimeRegistry } from "./UptimeRegistry"
import { UptimeScheduler } from "./UptimeScheduler"
import { UptimeSpanExporter } from "./UptimeSpanExporter"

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
	/** Returned by the stubbed monitor list; replace to simulate API changes. */
	targets: ReadonlyArray<UptimeProbeTarget>
	listFails: boolean
	/** Every target handed to the prober, as it was at check time, with the check time. */
	readonly checked: Array<{ readonly at: number; readonly target: UptimeProbeTarget }>
	readonly reported: Array<ReadonlyArray<UptimeCheckReport>>
}

const makeHarness = (targets: ReadonlyArray<UptimeProbeTarget>): Harness => ({
	targets,
	listFails: false,
	checked: [],
	reported: [],
})

/** Real registry, reporter and scheduler over a stubbed API and a prober where every check fails. */
const harnessLayer = (harness: Harness, env: ScraperEnvConfig = testEnv) =>
	UptimeScheduler.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				UptimeRegistry.layer,
				UptimeReporter.layer,
				Layer.succeed(UptimeProber, {
					check: (target) =>
						Effect.gen(function* () {
							const at = yield* Clock.currentTimeMillis
							harness.checked.push({ at, target })
							// A slow, failing check: cadence must hold anyway.
							yield* Effect.sleep(Duration.seconds(4))
							return new UptimeCheckReport({
								monitorId: target.id,
								checkedAt: at,
								ok: false,
								durationMs: 4000,
								statusCode: 503,
								error: "Status 503, expected 2xx",
								traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
							})
						}),
				}),
				Layer.succeed(UptimeSpanExporter, {
					record: () => Effect.void,
					pending: Effect.succeed(0),
					run: Effect.never,
				}),
			),
		),
		Layer.provide(
			Layer.mergeAll(
				Layer.succeed(ApiClient, {
					listTargets: Effect.succeed([]),
					reportResults: () => Effect.void,
					listUptimeTargets: Effect.suspend(() =>
						harness.listFails
							? Effect.fail(new ApiRequestError({ message: "api down", status: 503 }))
							: Effect.succeed(harness.targets),
					),
					reportUptimeResults: (results) => Effect.sync(() => void harness.reported.push(results)),
				}),
				Layer.succeed(ScraperEnv, env),
			),
		),
		Layer.provide(Layer.succeed(StartJitter, () => 0)),
	)

const startScheduler = Effect.gen(function* () {
	const scheduler = yield* UptimeScheduler
	yield* Effect.forkChild(scheduler.run)
	yield* TestClock.adjust(Duration.millis(0))
	return scheduler
})

const checksOf = (harness: Harness, id: string) =>
	Arr.map(
		Arr.filter(harness.checked, (entry) => entry.target.id === id),
		(entry) => entry.at / 1000,
	)

describe("UptimeScheduler", () => {
	it.effect("holds one org to its share of the permits, so another org's check still runs", () =>
		Effect.gen(function* () {
			const busy = Arr.makeBy(6, (index) =>
				mkUptimeTarget({
					id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${index}`,
					orgId: "org_busy",
					intervalSeconds: 3600,
				}),
			)
			const quiet = mkUptimeTarget({ id: MONITOR_B, orgId: "org_quiet", intervalSeconds: 3600 })
			const harness = makeHarness([...busy, quiet])
			// Four permits in all, two per org: without the share, the busy org's six would take all four.
			const env = { ...testEnv, UPTIME_CONCURRENCY: 4, UPTIME_ORG_CONCURRENCY: 2 }
			yield* startScheduler.pipe(Effect.provide(harnessLayer(harness, env)))
			yield* TestClock.adjust(Duration.seconds(10))
			const startsOf = (orgId: string) =>
				Arr.map(
					Arr.filter(harness.checked, (entry) => entry.target.orgId === orgId),
					(entry) => entry.at / 1000,
				)
			// Each check takes 4 s: the busy org runs two at a time, the quiet org is never queued.
			assert.deepStrictEqual(startsOf("org_busy"), [0, 0, 4, 4, 8, 8])
			assert.deepStrictEqual(startsOf("org_quiet"), [0])
		}),
	)

	it.effect("lets several orgs fill the shared permits together", () =>
		Effect.gen(function* () {
			const targets = Arr.makeBy(6, (index) =>
				mkUptimeTarget({
					id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${index}`,
					orgId: `org_${index % 3}`,
					intervalSeconds: 3600,
				}),
			)
			const harness = makeHarness(targets)
			// Three orgs with two checks each, but only four permits: the org share does not raise the total.
			const env = { ...testEnv, UPTIME_CONCURRENCY: 4, UPTIME_ORG_CONCURRENCY: 2 }
			yield* startScheduler.pipe(Effect.provide(harnessLayer(harness, env)))
			yield* TestClock.adjust(Duration.seconds(10))
			assert.deepStrictEqual(
				Arr.map(harness.checked, (entry) => entry.at / 1000),
				[0, 0, 0, 0, 4, 4],
			)
		}),
	)

	it.effect("holds its cadence over hundreds of checks and still stops once removed", () =>
		Effect.gen(function* () {
			const harness = makeHarness([mkUptimeTarget({ intervalSeconds: 30 })])
			yield* startScheduler.pipe(Effect.provide(harnessLayer(harness)))
			yield* TestClock.adjust(Duration.seconds(15_000))
			const checks = checksOf(harness, MONITOR_A)
			assert.strictEqual(checks.length, 501)
			assert.isTrue(Arr.every(checks, (at, index) => at === index * 30))

			// The t=15060 reconcile drops it; no check runs after that.
			harness.targets = []
			yield* TestClock.adjust(Duration.seconds(300))
			const after = checksOf(harness, MONITOR_A)
			assert.isAtMost(after.length, 503)
			assert.isTrue(Arr.every(after, (at) => at <= 15_060))
		}),
	)
})
