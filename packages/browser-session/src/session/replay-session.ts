// The full replay-session lifecycle, shared by both SDKs: rrweb recording +
// distilled event capture + session metadata rows, with suspend/resume across
// tab visibility. `@maple-dev/browser` layers OTel tracing on top; the Effect
// client SDK loads this lazily (rrweb rides in a code-split chunk) when its
// `replay` option is on.
//
// Everything about the lifecycle itself — heartbeat, visibility/pagehide
// wiring, idle rotation, metadata rows — lives in `./lifecycle`, shared
// with the metadata-only path. This module is the recorded configuration of it.
import { type EventCapture, startEventCapture } from "../replay/events"
import {
	type BufferedRecorder,
	type Recorder,
	startBufferedRecording,
	startRecording,
} from "../replay/record"
import {
	type ErrorNoiseFilter,
	type IngestConfig,
	type NetworkBodyOptions,
	postSessionMeta,
} from "../platform/transport"
import { type SessionLifecycleHandle, type SessionLifecycleOptions, startSessionLifecycle } from "./lifecycle"
import { markReplayTriggered } from "./replay-session-state"
import { storedReplayMode, type ReplayMode } from "./session"
import { getObservedTraceIds, publishSessionSink } from "./sink"

export { setActiveTraceIdProvider } from "../events/events-sink"

export interface ReplaySessionOptions extends SessionLifecycleOptions {
	readonly endpoint: string
	readonly ingestKey?: string | undefined
	/** `x-maple-sdk` value — `sdkHint(name, version)`. */
	readonly sdk: string
	readonly maskAllInputs: boolean
	readonly maskAllText: boolean
	/** Record `<canvas>` content at this many frames per second. Off when unset or 0. */
	readonly canvasFps?: number | undefined
	/** Keep request and response bodies of these URLs on replay network events. */
	readonly networkBodies?: NetworkBodyOptions | undefined
	/** Uncaught errors that are not the app's: the sink this session starts after a rotation skips them too. */
	readonly isErrorNoise?: ErrorNoiseFilter | undefined
	/** Notifies consumers that the session id used for span linking changed. */
	readonly onSessionChange?: ((sessionId: string) => void) | undefined
	/**
	 * `record` (default) uploads as it goes. `buffer` keeps the last minute in
	 * memory and uploads nothing until `trigger()`, typically on an error.
	 */
	readonly mode?: "record" | "buffer" | undefined
}

export interface ReplaySessionHandle extends SessionLifecycleHandle {
	/**
	 * Keep this session's replay: upload the buffered minute and record the rest
	 * of the session. A no-op unless the session is buffering.
	 */
	readonly trigger: () => Promise<void>
}

/**
 * Start recording the current browser session. Publishes the session sink,
 * posts an `active` metadata row, and installs visibility handlers:
 * hidden → flush + `ended` row (with observed trace ids), capture kept running;
 * visible → re-resolve the session (rotating if idle-expired, which restarts
 * capture under the new id) and post a fresh `active` row. `pagehide`, consent
 * revoke and a tab hidden past the idle timeout stop capture. Metadata versions
 * are monotonic per session, so the latest row always wins on the backend.
 *
 * Returns undefined outside a browser. Sampling is the caller's decision.
 */
export function startReplaySession(options: ReplaySessionOptions): ReplaySessionHandle | undefined {
	if (typeof window === "undefined") return undefined

	const engineConfig: IngestConfig = {
		endpoint: options.endpoint.replace(/\/$/, ""),
		ingestKey: options.ingestKey,
		sdk: options.sdk,
		maskAllInputs: options.maskAllInputs,
		maskAllText: options.maskAllText,
		getIdentity: options.getIdentity,
		isErrorNoise: options.isErrorNoise,
		canvasFps: options.canvasFps,
		networkBodies: options.networkBodies,
	}

	let recorder: Recorder | undefined
	let buffered: BufferedRecorder | undefined
	let events: EventCapture | undefined
	let publishedSessionId: string | undefined
	const pageMode = options.mode ?? "record"
	/** The session's mode: a later page's session taken over keeps the one it was stored with. */
	let mode: ReplayMode = pageMode
	let triggered = mode === "record"
	/** Clicks the buffered recorder saw before a trigger replaced it. */
	let clicksBeforeTrigger = 0

	const publish = (sessionId: string): void => {
		if (publishedSessionId === sessionId) return
		publishedSessionId = sessionId
		publishSessionSink(sessionId)
	}

	const startStreaming = (sessionId: string): void => {
		recorder = startRecording(engineConfig, sessionId)
		// Distilled events (console/network/error/clicks) ride along. Navigation
		// is observed by the sink, which runs whether or not replay is sampled.
		events = startEventCapture(engineConfig, sessionId)
	}

	const lifecycle = startSessionLifecycle(
		{ ...options, getTraceIds: getObservedTraceIds },
		{
			// Recorded from the start, or from the moment a buffered session is triggered.
			recorded: () => triggered,
			buffered: () => mode === "buffer",
			post: (row, keepalive) => {
				void postSessionMeta(engineConfig, row, keepalive)
			},
			// rrweb sees mouse interactions the distilled capture may mask away, so
			// the recorder is the better click source while it is running.
			clicksSinceStart: () =>
				mode === "off"
					? undefined
					: clicksBeforeTrigger + (recorder?.getClickCount() ?? buffered?.getClickCount() ?? 0),
			onStart: (record) => {
				publish(record.id)
				clicksBeforeTrigger = 0
				if (triggered) startStreaming(record.id)
				else if (mode === "buffer") buffered = startBufferedRecording(engineConfig, record.id)
			},
			onSuspend: ({ flush, keepalive }) => {
				const stoppingRecorder = recorder
				const stoppingEvents = events
				recorder = undefined
				events = undefined
				// Untriggered, the buffer holds nothing anyone asked to keep.
				buffered?.stop()
				buffered = undefined
				const flushed = flush
					? Promise.all([
							stoppingRecorder?.flushAndStop(keepalive),
							stoppingEvents?.flush(keepalive),
						]).then(() => {})
					: undefined
				// A revoke discards immediately. Both paths detach before any await.
				if (!flush) stoppingRecorder?.stop()
				stoppingEvents?.stop()
				return flushed
			},
			// A hidden tab only flushes: rrweb, the buffer and the capture patches stay
			// as they are, so showing it again costs no new snapshot or re-patching.
			onPause: async ({ keepalive }) => {
				await Promise.all([recorder?.flush(keepalive), events?.flush(keepalive)])
			},
			onSessionChange: (sessionId) => {
				// A session minted by rotation has no stored mode yet and takes this page's.
				mode = storedReplayMode(sessionId) ?? pageMode
				triggered = mode === "record"
				publish(sessionId)
				options.onSessionChange?.(sessionId)
			},
		},
	)
	if (!lifecycle) return undefined

	return {
		get sessionId() {
			return lifecycle.sessionId
		},
		announce: lifecycle.announce,
		shutdown: lifecycle.shutdown,
		trigger: async () => {
			if (triggered || mode === "off") return
			triggered = true
			const sessionId = lifecycle.sessionId
			markReplayTriggered(sessionId)
			const pending = buffered
			buffered = undefined
			// Suspended (a hidden page): the next run starts streaming by itself.
			if (!pending) return
			clicksBeforeTrigger = pending.getClickCount()
			// Claims its chunk seqs before the streaming recorder can.
			const drained = pending.drain()
			pending.stop()
			startStreaming(sessionId)
			lifecycle.announce()
			await drained
		},
	}
}
