// The batching queue behind spans and log records: export every `delayMs`, or
// as soon as a full batch is queued, and flush whenever the page is hidden.
import { context, diag, TraceFlags } from "@opentelemetry/api"
import { beginExport } from "./inflight"
import { suppressTracing } from "./propagation"
import {
	type ExportResult,
	ExportResultCode,
	type ReadableSpan,
	type SpanExporter,
	type SpanProcessor,
} from "./span"

const MAX_QUEUE = 2048
const MAX_BATCH = 512
const EXPORT_TIMEOUT_MS = 30_000

export interface BatchExporter<T> {
	export(items: T[], callback: (result: ExportResult) => void): void
	forceFlush?(): Promise<void>
	shutdown(): Promise<void>
}

export class BatchQueue<T> {
	private queue: T[] = []
	private timer: ReturnType<typeof setTimeout> | undefined
	private exporting = false
	private shutdownPromise: Promise<void> | undefined
	private readonly listening: boolean
	private readonly inflight = new Set<Promise<void>>()
	private readonly onHidden = (): void => {
		if (document.visibilityState === "hidden") {
			this.forceFlush().catch((error: unknown) => diag.error("batch flush failed", error))
		}
	}

	/**
	 * `strict` (spans): export within the flush call, and a failed export fails the flush.
	 * Otherwise (logs): export a microtask later, and a failure is only logged.
	 */
	constructor(
		private readonly exporter: BatchExporter<T>,
		private readonly delayMs: number,
		private readonly strict: boolean,
	) {
		this.listening = typeof document !== "undefined" && typeof document.addEventListener === "function"
		if (this.listening) document.addEventListener("visibilitychange", this.onHidden)
	}

	add(item: T): void {
		if (this.shutdownPromise || this.queue.length >= MAX_QUEUE) return
		this.queue.push(item)
		this.maybeStartTimer()
	}

	forceFlush(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise
		return this.flushAll()
	}

	shutdown(): Promise<void> {
		this.shutdownPromise ??= Promise.resolve().then(async () => {
			if (this.listening) document.removeEventListener("visibilitychange", this.onHidden)
			try {
				await this.flushAll()
			} finally {
				await this.exporter.shutdown()
			}
		})
		return this.shutdownPromise
	}

	/** The queued batches, and any export already in flight, whose failure that export's own caller reports. */
	private async flushAll(): Promise<void> {
		const inflight = [...this.inflight]
		// Reserve every batch first. A flush inside the first exporter must wait
		// for the rest without taking them away from this caller.
		const batches = Array.from({ length: Math.ceil(this.queue.length / MAX_BATCH) }, () =>
			this.takeBatch(),
		)
		const pending = [...inflight, ...batches.map((batch) => this.exportBatch(batch))]
		try {
			await Promise.all(pending)
		} catch (error) {
			// A failed flush must still finish draining before shutdown closes the exporter.
			await Promise.allSettled(pending)
			throw error
		}
	}

	private takeBatch() {
		this.clearTimer()
		return { items: this.queue.splice(0, MAX_BATCH), finish: beginExport(this.inflight) }
	}

	private exportBatch(batch: { items: T[]; finish: () => void }): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined
		const exported = new Promise<void>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error("Timeout")), EXPORT_TIMEOUT_MS)
			// The exporter's own request must not be traced.
			const run = (): void =>
				context.with(suppressTracing(context.active()), () =>
					this.exporter.export(batch.items, (result) => {
						if (result.code === ExportResultCode.SUCCESS) resolve()
						else reject(result.error ?? new Error("export failed"))
					}),
				)
			// Spans export within the flush call, which an unload needs; log records a
			// microtask later, as the OTel logs processor did, so a page's exit flush
			// sends its spans first and the logs take the keepalive room they leave.
			if (this.strict) run()
			else Promise.resolve().then(run).catch(reject)
		})
		const settled = (): void => {
			// A synchronous serialization failure never invokes the exporter callback.
			clearTimeout(timer)
			batch.finish()
		}
		exported.then(settled, settled)
		return this.strict
			? exported
			: exported.catch((error: unknown) => diag.error("batch export failed", error))
	}

	private maybeStartTimer(): void {
		if (this.exporting) return
		const flush = (): void => {
			if (this.queue.length === 0) return
			this.exporting = true
			this.exportBatch(this.takeBatch())
				.catch((error: unknown) => diag.error("batch export failed", error))
				.finally(() => {
					this.exporting = false
					if (this.queue.length > 0) {
						this.clearTimer()
						this.maybeStartTimer()
					}
				})
		}
		if (this.queue.length >= MAX_BATCH) return flush()
		if (this.timer !== undefined) return
		this.timer = setTimeout(flush, this.delayMs)
	}

	private clearTimer(): void {
		if (this.timer === undefined) return
		clearTimeout(this.timer)
		this.timer = undefined
	}
}

/** Queues sampled spans as they end and exports them in batches. */
export class BatchSpanProcessor implements SpanProcessor {
	private readonly queue: BatchQueue<ReadableSpan>

	constructor(options: { readonly exporter: SpanExporter; readonly scheduledDelayMillis: number }) {
		this.queue = new BatchQueue(options.exporter, options.scheduledDelayMillis, true)
	}

	onStart(): void {}

	onEnd(span: ReadableSpan): void {
		if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0) this.queue.add(span)
	}

	forceFlush(): Promise<void> {
		return this.queue.forceFlush()
	}

	shutdown(): Promise<void> {
		return this.queue.shutdown()
	}
}
