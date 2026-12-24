import {
	Number as Num,
	Array as Arr,
	Context,
	Duration,
	Effect,
	Layer,
	Metric,
	Queue,
	Ref,
	Schedule,
} from "effect"
import type { ScrapeResultReport } from "@maple/domain/http/scraper-internal"
import { type UptimeCheckReport, UPTIME_CHECK_REPORT_BATCH_MAX } from "@maple/domain/uptime"
import { ApiClient, type ApiRequestError } from "./ApiClient"
import { bufferedResults, bufferedUptimeResults } from "./Metrics"
import { isTransientStatus } from "./retry"

/** Bounds memory while the API is unreachable: the oldest results are dropped first. */
const MAX_BUFFERED_RESULTS = 10_000
/**
 * Max results per POST; one 10k-result body overwhelmed the API Worker (edge 503). Also the
 * API's cap on an uptime results POST, which refuses a larger batch with a 400.
 */
export const REPORT_BATCH_SIZE = UPTIME_CHECK_REPORT_BATCH_MAX
/** Pause after a partial batch, so steady state is one POST per interval. */
export const REPORT_INTERVAL = Duration.seconds(10)
const RETRY = Schedule.min([Schedule.exponential(Duration.seconds(1)), Schedule.spaced(Duration.seconds(30))])
const FINAL_FLUSH_TIMEOUT = Duration.seconds(5)

export interface BatchReporterApi<A> {
	readonly record: (report: A) => Effect.Effect<void>
	/** Results not yet acknowledged by the API: queued plus the batch in flight. */
	readonly pending: Effect.Effect<number>
	/**
	 * Deliver results to the API in order, retrying a transiently failed batch until it lands.
	 * On interruption, one bounded best-effort flush of everything still held.
	 */
	readonly run: Effect.Effect<never>
}

export type ResultReporterApi = BatchReporterApi<ScrapeResultReport>

/** A bounded, ordered, batched delivery queue in front of one API report call. */
export const makeBatchReporter = <A>(options: {
	readonly deliver: (batch: ReadonlyArray<A>) => Effect.Effect<void, ApiRequestError>
	readonly gauge: Metric.Gauge<number>
	/** Span around one batch's delivery, retries included: it errors only if the batch is dropped. */
	readonly spanName: string
	/** Span around the shutdown flush: it errors if the flush drops results. */
	readonly shutdownSpanName: string
	/** Plural noun for log lines, e.g. `scrape results`. */
	readonly noun: string
}): Effect.Effect<BatchReporterApi<A>> =>
	Effect.gen(function* () {
		const { deliver, gauge, noun, spanName, shutdownSpanName } = options
		const queue = yield* Queue.sliding<A>(MAX_BUFFERED_RESULTS)

		// The batch under delivery has left the queue but is still undelivered.
		const inFlight = yield* Ref.make(0)
		const pending = Effect.map(Ref.get(inFlight), (held) => Num.sum(held, Queue.sizeUnsafe(queue)))
		const publishGauge = Effect.flatMap(pending, (count) => Metric.update(gauge, count))

		const record = (report: A) => Queue.offer(queue, report).pipe(Effect.andThen(publishGauge))

		const finalFlush = (held: ReadonlyArray<A>) =>
			Effect.gen(function* () {
				const all = [...held, ...(yield* Queue.clear(queue))]
				let refusal: ApiRequestError | undefined
				// A refused batch must not take the healthy ones behind it down with it.
				yield* Effect.forEach(
					Arr.chunksOf(all, REPORT_BATCH_SIZE),
					(batch) =>
						deliver(batch).pipe(
							Effect.catchIf(
								(error) => !isTransientStatus(error.status),
								(error) =>
									Effect.sync(() => {
										refusal = error
									}),
							),
						),
					{ discard: true },
				)
				if (refusal !== undefined) return yield* refusal
			}).pipe(
				Effect.timeout(FINAL_FLUSH_TIMEOUT),
				// Anything this fails to deliver is dropped, so the span errors.
				Effect.withSpan(shutdownSpanName),
				Effect.catch((error) =>
					Effect.logWarning(`Dropped unreported ${noun} on shutdown`).pipe(
						Effect.annotateLogs({ error: error.message }),
					),
				),
			)

		const deliverBatch = (batch: ReadonlyArray<A>) =>
			deliver(batch).pipe(
				Effect.tapError((error) =>
					Effect.logWarning(`Failed to report ${noun}, retrying`).pipe(
						Effect.annotateLogs({ error: error.message, batchSize: batch.length }),
					),
				),
				// Transient failures retry until they land; a refusal (400, 401) would block every later batch.
				Effect.retry({ schedule: RETRY, while: (error) => isTransientStatus(error.status) }),
				Effect.withSpan(spanName, { attributes: { "maple.report.batch_size": batch.length } }),
				Effect.catch((error) =>
					Effect.logWarning(`Dropped ${noun} the API refused`).pipe(
						Effect.annotateLogs({ error: error.message, batchSize: batch.length }),
					),
				),
			)

		// Uninterruptible between the take and `onInterrupt`: a batch interrupted there has left the
		// queue, so no flush would find it.
		const deliverNext = Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const batch = yield* restore(Queue.takeBetween(queue, 1, REPORT_BATCH_SIZE))
				yield* Ref.set(inFlight, batch.length)
				yield* restore(deliverBatch(batch)).pipe(
					Effect.onInterrupt(() => finalFlush(batch)),
					Effect.ensuring(Ref.set(inFlight, 0).pipe(Effect.andThen(publishGauge))),
				)
				if (batch.length < REPORT_BATCH_SIZE) yield* restore(Effect.sleep(REPORT_INTERVAL))
			}),
		)

		const run = Effect.forever(deliverNext).pipe(Effect.onInterrupt(() => finalFlush([])))

		return { record, pending, run } satisfies BatchReporterApi<A>
	})

export class ResultReporter extends Context.Service<ResultReporter, ResultReporterApi>()(
	"@maple/scraper/ResultReporter",
	{
		make: Effect.gen(function* () {
			const api = yield* ApiClient
			return yield* makeBatchReporter<ScrapeResultReport>({
				deliver: api.reportResults,
				gauge: bufferedResults,
				spanName: "ResultReporter.deliver",
				shutdownSpanName: "ResultReporter.shutdown_flush",
				noun: "scrape results",
			})
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}

/** Uptime check outcomes, delivered to `/api/internal/uptime-results` like scrape results. */
export class UptimeReporter extends Context.Service<UptimeReporter, BatchReporterApi<UptimeCheckReport>>()(
	"@maple/scraper/UptimeReporter",
	{
		make: Effect.gen(function* () {
			const api = yield* ApiClient
			return yield* makeBatchReporter<UptimeCheckReport>({
				deliver: api.reportUptimeResults,
				gauge: bufferedUptimeResults,
				spanName: "UptimeReporter.deliver",
				shutdownSpanName: "UptimeReporter.shutdown_flush",
				noun: "uptime check results",
			})
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
