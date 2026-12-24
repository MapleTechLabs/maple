import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Exit, Fiber, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { ScrapeResultReport } from "@maple/domain/http/scraper-internal"
import { ScrapeTargetId } from "@maple/primitives"

import { ApiClient, ApiRequestError } from "./ApiClient"

import { REPORT_BATCH_SIZE, REPORT_INTERVAL, ResultReporter } from "./ResultReporter"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"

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

describe("ResultReporter", () => {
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

	it.effect("delivers the batches behind one the API refuses during the shutdown flush", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			const tracer = makeCapturingTracer()
			let calls = 0
			// The first POST hangs; the shutdown flush sends that batch again, and the API refuses it.
			harness.reportImpl = () => {
				calls += 1
				if (calls === 1) return Effect.never
				return calls === 2
					? Effect.fail(new ApiRequestError({ message: "bad request", status: 400 }))
					: Effect.void
			}
			yield* Effect.gen(function* () {
				const reporter = yield* ResultReporter
				const last = report(REPORT_BATCH_SIZE)
				yield* Effect.forEach(Arr.makeBy(REPORT_BATCH_SIZE, report), reporter.record, {
					discard: true,
				})
				yield* reporter.record(last)
				const fiber = yield* Effect.forkChild(reporter.run)
				yield* TestClock.adjust(Duration.millis(0))

				yield* Fiber.interrupt(fiber)
				assert.deepStrictEqual(harness.delivered, [[last]])
				const flush = Arr.getUnsafe(endedSpansNamed(tracer.ended, "ResultReporter.shutdown_flush"), 0)
				assert.isTrue(Exit.isFailure(flush.exit))
			}).pipe(Effect.provide(Layer.merge(reporterLayer(harness), tracer.layer)))
		}),
	)
})
