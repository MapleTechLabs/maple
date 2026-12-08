import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Exit, Fiber, Layer, Metric, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { ScrapeResultReport } from "@maple/domain/http/scraper-internal"
import { ScrapeTargetId } from "@maple/primitives"
import { UptimeMonitorId } from "@maple/primitives"
import { UptimeCheckReport, UptimeCheckReportList, UPTIME_CHECK_REPORT_BATCH_MAX } from "@maple/domain/uptime"
import { ApiClient, ApiRequestError } from "./ApiClient"
import { bufferedResults } from "./Metrics"
import { REPORT_BATCH_SIZE, REPORT_INTERVAL, ResultReporter, UptimeReporter } from "./ResultReporter"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"
import { MONITOR_A } from "./testing/uptime"

const monitorId = Schema.decodeSync(UptimeMonitorId)(MONITOR_A)

const targetId = Schema.decodeSync(ScrapeTargetId)("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
const report = (scrapedAt: number) => new ScrapeResultReport({ targetId, scrapedAt, error: null })

interface Harness {
	readonly delivered: Array<ReadonlyArray<ScrapeResultReport>>
	reportImpl: () => Effect.Effect<void, ApiRequestError>
}

const makeHarness = (): Harness => ({ delivered: [], reportImpl: () => Effect.void })

const reporterLayer = (harness: Harness) =>
	ResultReporter.layer.pipe(
		Layer.provide(
			Layer.succeed(ApiClient, {
				listTargets: Effect.succeed([]),
				listUptimeTargets: Effect.succeed([]),
				reportUptimeResults: () => Effect.void,
				reportResults: (results) =>
					Effect.suspend(() => harness.reportImpl()).pipe(
						Effect.tap(() => Effect.sync(() => harness.delivered.push(results))),
					),
			}),
		),
	)

const scrapedAts = (harness: Harness) => Arr.map(harness.delivered.flat(), (r) => r.scrapedAt)

describe("ResultReporter", () => {
	it.effect("delivers in order, in batches of at most REPORT_BATCH_SIZE, one POST per interval", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				const total = REPORT_BATCH_SIZE * 2 + 5
				yield* Effect.forEach(
					Array.from({ length: total }, (_, i) => report(i)),
					reporter.record,
					{
						discard: true,
					},
				)
				yield* Effect.forkChild(reporter.run)
				// Three back-to-back POSTs outrun a single scheduler turn.
				yield* Effect.repeat(Effect.yieldNow, { times: 10 })

				// Full batches go out back to back; the partial one ends the burst.
				assert.deepStrictEqual(
					Arr.map(harness.delivered, (batch) => batch.length),
					[REPORT_BATCH_SIZE, REPORT_BATCH_SIZE, 5],
				)
				assert.deepStrictEqual(
					scrapedAts(harness),
					Array.from({ length: total }, (_, i) => i),
				)

				// Results recorded after a partial batch wait for the next interval.
				yield* reporter.record(report(total))
				yield* TestClock.adjust(Duration.millis(Duration.toMillis(REPORT_INTERVAL) - 1))
				assert.lengthOf(harness.delivered, 3)
				yield* TestClock.adjust(Duration.millis(1))
				assert.lengthOf(harness.delivered, 4)
				assert.strictEqual(yield* reporter.pending, 0)
			}).pipe(Effect.provide(reporterLayer(harness)))
		}),
	)

	it.effect("retries a failed batch until the API recovers, without reordering", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			let apiUp = false
			harness.reportImpl = () =>
				apiUp ? Effect.void : Effect.fail(new ApiRequestError({ message: "api down", status: 503 }))
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.seconds(10))
				yield* reporter.record(report(2))
				assert.lengthOf(harness.delivered, 0)

				apiUp = true
				// Retry delay is capped at 30s.
				yield* TestClock.adjust(Duration.seconds(30))
				yield* TestClock.adjust(REPORT_INTERVAL)
				assert.deepStrictEqual(scrapedAts(harness), [1, 2])
			}).pipe(Effect.provide(reporterLayer(harness)))
		}),
	)

	it.effect("errors the delivery span only for a batch it drops, not one it retried", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			const tracer = makeCapturingTracer()
			const outcomes = [
				new ApiRequestError({ message: "api down", status: null }),
				null,
				new ApiRequestError({ message: "bad request", status: 400 }),
			]
			harness.reportImpl = () => {
				const outcome = outcomes.shift() ?? null
				return outcome === null ? Effect.void : Effect.fail(outcome)
			}
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				yield* Effect.forkChild(reporter.run)
				// The first attempt fails, the retry after 1s lands.
				yield* TestClock.adjust(Duration.seconds(1))
				yield* reporter.record(report(2))
				yield* TestClock.adjust(REPORT_INTERVAL)
				const spans = endedSpansNamed(tracer.ended, "ResultReporter.deliver")
				assert.lengthOf(spans, 2)
				assert.isTrue(Exit.isSuccess(Arr.getUnsafe(spans, 0).exit))
				assert.isTrue(Exit.isFailure(Arr.getUnsafe(spans, 1).exit))
			}).pipe(Effect.provide(Layer.merge(reporterLayer(harness), tracer.layer)))
		}),
	)

	it.effect("drops a batch the API refuses and delivers the next one", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			let calls = 0
			harness.reportImpl = () =>
				calls++ === 0
					? Effect.fail(new ApiRequestError({ message: "bad request", status: 400 }))
					: Effect.void
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.millis(0))
				yield* reporter.record(report(2))
				yield* TestClock.adjust(REPORT_INTERVAL)
				assert.deepStrictEqual(scrapedAts(harness), [2])
				assert.strictEqual(yield* reporter.pending, 0)
			}).pipe(Effect.provide(reporterLayer(harness)))
		}),
	)

	it.effect("counts a batch stuck in delivery as pending", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			let calls = 0
			// Only the first POST stalls, so the shutdown flush at teardown completes.
			harness.reportImpl = () => (calls++ === 0 ? Effect.never : Effect.void)
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.millis(0))
				yield* reporter.record(report(2))

				assert.strictEqual(yield* reporter.pending, 2)
				assert.strictEqual((yield* Metric.value(bufferedResults)).value, 2)
			}).pipe(Effect.provide(reporterLayer(harness)))
		}),
	)

	it.effect("flushes the in-flight batch and the queue once on shutdown", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			let calls = 0
			// The first POST hangs; the shutdown flush goes through.
			harness.reportImpl = () => (calls++ === 0 ? Effect.never : Effect.void)
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				const fiber = yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.millis(0))
				yield* reporter.record(report(2))

				yield* Fiber.interrupt(fiber)
				assert.deepStrictEqual(scrapedAts(harness), [1, 2])
				assert.strictEqual(yield* reporter.pending, 0)
			}).pipe(Effect.provide(reporterLayer(harness)))
		}),
	)

	it.effect("errors the shutdown flush span when the flush drops results", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			const tracer = makeCapturingTracer()
			let calls = 0
			// The first POST hangs; the API refuses the shutdown flush.
			harness.reportImpl = () =>
				calls++ === 0
					? Effect.never
					: Effect.fail(new ApiRequestError({ message: "bad request", status: 400 }))
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				yield* reporter.record(report(1))
				const fiber = yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.millis(0))

				yield* Fiber.interrupt(fiber)
				const flushes = endedSpansNamed(tracer.ended, "ResultReporter.shutdown_flush")
				assert.isTrue(flushes.length > 0 && Exit.isFailure(Arr.getUnsafe(flushes, 0).exit))
			}).pipe(Effect.provide(Layer.merge(reporterLayer(harness), tracer.layer)))
		}),
	)
})

describe("UptimeReporter", () => {
	it.effect("never posts a batch the API's uptime results endpoint would refuse", () =>
		Effect.gen(function* () {
			const delivered: Array<ReadonlyArray<UptimeCheckReport>> = []
			const layer = UptimeReporter.layer.pipe(
				Layer.provide(
					Layer.succeed(ApiClient, {
						listTargets: Effect.succeed([]),
						listUptimeTargets: Effect.succeed([]),
						reportResults: () => Effect.void,
						reportUptimeResults: (results) => Effect.sync(() => void delivered.push(results)),
					}),
				),
			)
			yield* Effect.gen(function* () {
				const reporter = yield* UptimeReporter
				const total = UPTIME_CHECK_REPORT_BATCH_MAX * 2 + 1
				const reports = Array.from(
					{ length: total },
					(_, i) =>
						new UptimeCheckReport({
							monitorId,
							checkedAt: i,
							ok: true,
							durationMs: 5,
							statusCode: 200,
							error: null,
							traceId: null,
						}),
				)
				yield* Effect.forEach(reports, reporter.record, { discard: true })
				yield* Effect.forkChild(reporter.run)
				yield* Effect.repeat(Effect.yieldNow, { times: 10 })
				assert.strictEqual(delivered.flat().length, total)
				const decode = Schema.decodeUnknownExit(UptimeCheckReportList)
				assert.isTrue(Arr.every(delivered, (batch) => decode(batch)._tag === "Success"))
			}).pipe(Effect.provide(layer))
		}),
	)
})
