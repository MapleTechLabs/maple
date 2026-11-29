import { getActiveSink, type SessionEventSink } from "./events-sink"
import { clearSessionSink } from "../session/sink"

/**
 * The SDK runtimes' shared teardown of the event sink. The flush takes the
 * buffer first; detaching before awaiting it sends events emitted meanwhile to
 * the pending queue, which the next sink drains, instead of a stopped sink.
 */
export function stopEventSink(options: {
	/** The sink this runtime started. */
	readonly sink: SessionEventSink
	/** The session the runtime ended under; a rotation may have replaced `sink` with the live one. */
	readonly sessionId: string | undefined
	/** The published session sink to clear, when known. */
	readonly clearSessionId: string | undefined
	readonly flush: boolean
}): Promise<void> {
	const live = getActiveSink()
	const sink =
		live !== undefined && options.sessionId !== undefined && live.sessionId === options.sessionId
			? live
			: options.sink
	const flushed = options.flush ? sink.flush(true) : Promise.resolve()
	sink.stop()
	if (sink !== options.sink) options.sink.stop()
	if (options.clearSessionId !== undefined) clearSessionSink(options.clearSessionId)
	return flushed
}
