import { Number as Num, Result } from "effect"

/** Telemetry an exporter gave up on. */
export interface ExportDrop {
	readonly signal: "traces" | "logs"
	readonly count: number
	/** Items of this signal dropped since the layer started. */
	readonly total: number
	/**
	 * `queue_full`: the buffer was full, usually while exports failed or fell behind.
	 * `rejected`: the endpoint refused the batch for good (a 4xx other than 408 or 429).
	 */
	readonly reason: "queue_full" | "rejected"
}

export interface DropOptions {
	/**
	 * Called when the SDK drops telemetry. Without it the SDK warns on `console`
	 * when a signal's dropped total reaches 1, 10, 100, ...
	 */
	readonly onDrop?: ((drop: ExportDrop) => void) | undefined
}

export type ReportDrop = (
	signal: ExportDrop["signal"],
	reason: ExportDrop["reason"],
) => (count: number) => void

/** The order of magnitude of a running (integer) total, -1 before anything was dropped. */
const magnitude = (n: number) => (n === 0 ? -1 : Num.decrement(`${n}`.length))

const describe = (signal: ExportDrop["signal"], reason: ExportDrop["reason"]) => {
	const items = signal === "traces" ? "spans" : "log records"
	return reason === "queue_full"
		? `export queue full: ${items} dropped`
		: `ingest rejected ${items}, which were dropped`
}

const hint = (reason: ExportDrop["reason"], hasFixedQueue: boolean) =>
	reason === "queue_full"
		? hasFixedQueue
			? "Check that the ingest endpoint is reachable."
			: "Raise `maxQueueSize` or check that the ingest endpoint is reachable."
		: "Check the ingest key and the endpoint."

/**
 * One running total per signal. Without a caller hook it warns on `console` (not the
 * Effect logger, whose queue may be the full one) when the total reaches 1, 10, 100, ...
 * so an outage is reported without a line per dropped batch. A throwing hook is
 * contained: reporting a drop never fails an export.
 */
export const makeDropReporter = (
	options: DropOptions & {
		readonly logPrefix: string
		/** The preset has no `maxQueueSize` to raise. */
		readonly hasFixedQueue?: boolean
	},
): ReportDrop => {
	const totals = { traces: 0, logs: 0 }
	return (signal, reason) => (count) => {
		if (count <= 0) return
		const before = totals[signal]
		const total = Num.sum(before, count)
		totals[signal] = total
		if (options.onDrop !== undefined) {
			const onDrop = options.onDrop
			const outcome = Result.try(() => onDrop({ signal, count, total, reason }))
			if (Result.isFailure(outcome))
				console.error(`${options.logPrefix} onDrop threw:`, outcome.failure)
			return
		}
		if (magnitude(total) > magnitude(before)) {
			console.warn(
				`${options.logPrefix} ${describe(signal, reason)}, ${total} so far. ${hint(reason, options.hasFixedQueue === true)}`,
			)
		}
	}
}
