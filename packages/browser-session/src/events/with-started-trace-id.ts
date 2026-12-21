// Replay network capture helper, kept separate from `trace-id.ts` so the eager
// bundle does not ship `withStartedTraceId`.
import { slots, type TraceSlot } from "./trace-id"

/** Run `fn`, returning its result and the trace id of the first span started during it. */
export function withStartedTraceId<T>(fn: () => T): {
	readonly result: T
	readonly traceId: string | undefined
} {
	const slot: TraceSlot = { traceId: undefined }
	slots.push(slot)
	try {
		return { result: fn(), traceId: slot.traceId }
	} finally {
		const index = slots.lastIndexOf(slot)
		if (index !== -1) slots.splice(index, 1)
	}
}
