// Replay bootstrap for the Effect client SDK. rrweb stays behind a dynamic
// import, while the consent-aware controller itself is always lightweight.
import {
	claimReplaySample,
	clearPendingChunk,
	clearPendingEvents,
	configurePrivacy,
	getSession,
	hasConsent,
	isLikelyBot,
	mayPersistIdentifier,
	onConsentChange,
	type PrivacyOptions,
	readSessionSink,
	rotateSession,
	setVisitorTracking,
	startEventSink,
	stopEventSink,
	type SessionEventSink,
	type MetadataSessionHandle,
} from "@maple/browser-session"
import { Number as Num, String as Str } from "effect"
import { CLIENT_SDK_HINT } from "../version.js"
import { browserNavigator } from "./browser-globals.js"
import { type ClientErrorOptions, defaultNoiseFilter } from "./error-noise.js"
import { setupStandaloneSession } from "./standalone-session.js"
import { getCurrentIdentity } from "./user.js"

export interface ClientReplayConfig {
	/** Record rrweb session replays. Default `true`. */
	readonly enabled?: boolean | undefined
	/** Fraction of sessions to record, 0–1. Default `1`. */
	readonly sampleRate?: number | undefined
	/** Mask all `<input>` values in the recording. Default `true`. */
	readonly maskAllInputs?: boolean | undefined
	/** Mask all text in the recording. Default `false`. */
	readonly maskAllText?: boolean | undefined
	/**
	 * Record `<canvas>` content at this many frames per second. Off by default,
	 * and never with `maskAllText`: canvas pixels can hold text.
	 */
	readonly canvasFps?: number | undefined
}

export interface ClientSessionConfig {
	readonly endpoint: string
	readonly ingestKey?: string | undefined
	readonly serviceName: string
	readonly environment?: string | undefined
	readonly serviceVersion?: string | undefined
	readonly replay?: ClientReplayConfig | undefined
	readonly emitSessionMeta?: boolean | undefined
	/** The page's error filters. Only `defaultFilters` applies to the session. */
	readonly errors?: ClientErrorOptions | undefined
	/** Consent, visitor-id persistence, and email capture. See `PrivacyOptions`. */
	readonly privacy?: PrivacyOptions | undefined
}

export interface ClientSessionHandle {
	/** Stop capture. `flush: false` is used for consent revocation. */
	readonly stop: (options?: { readonly flush?: boolean }) => Promise<void>
}

interface ReplayHandle {
	readonly sessionId: string
	readonly shutdown: (options?: { readonly flush?: boolean }) => Promise<void>
}

interface Runtime {
	readonly sink: SessionEventSink
	replay?: ReplayHandle | undefined
	metadata?: MetadataSessionHandle | undefined
}

/**
 * Own the complete client-session lifecycle. Consent can change after startup:
 * grant starts capture, revoke synchronously detaches producers and discards
 * buffers, and a later grant creates a clean runtime.
 */
export const startClientSession = (config: ClientSessionConfig): ClientSessionHandle => {
	// Kept for `stop`: a remount would otherwise add its `sanitizeUrl` on top of the last one.
	const removeSanitizer = configurePrivacy(config.privacy)
	if (!hasConsent()) clearPendingEvents()
	// React Native exposes window without a browser DOM or Web Crypto.
	if (typeof window === "undefined" || typeof document === "undefined") {
		return { stop: () => Promise.resolve(removeSanitizer()) }
	}
	// Another SDK already captures this page. Visitor tracking is page-wide, so this
	// copy's privacy still applies to the id that owner sends.
	if (readSessionSink()) {
		if (!mayPersistIdentifier()) setVisitorTracking(false)
		return { stop: () => Promise.resolve(removeSanitizer()) }
	}

	const engineConfig = {
		endpoint: Str.replace(/\/$/, "")(config.endpoint),
		ingestKey: config.ingestKey,
		sdk: CLIENT_SDK_HINT,
		maskAllInputs: config.replay?.maskAllInputs ?? true,
		maskAllText: config.replay?.maskAllText ?? false,
		getIdentity: getCurrentIdentity,
		// The session's error count leaves out what the issue list leaves out.
		isErrorNoise: defaultNoiseFilter(config.errors),
	}
	// Crawlers keep their session row and events but record no replay. See `isLikelyBot`.
	const replayEnabled =
		(config.replay?.enabled ?? true) &&
		typeof document !== "undefined" &&
		!isLikelyBot(browserNavigator()?.userAgent ?? "")
	let runtime: Runtime | undefined
	let stopped = false
	let generation = 0
	let rotateOnNextStart = false

	const stopRuntime = async (flush: boolean): Promise<void> => {
		generation = Num.increment(generation)
		const previous = runtime
		runtime = undefined
		if (!previous) return
		// Calling shutdown/stop before the first await makes revocation detach all
		// producers synchronously, even if a previous network flush is in flight.
		const replayShutdown = previous.replay?.shutdown({ flush })
		const metadataShutdown = previous.metadata?.shutdown({ flush })
		const currentSessionId = previous.replay?.sessionId ?? previous.metadata?.sessionId
		// Detach before awaiting the flush: events emitted during it queue for the next sink.
		await stopEventSink({
			sink: previous.sink,
			sessionId: currentSessionId,
			clearSessionId: currentSessionId,
			flush,
		})
		await Promise.all([replayShutdown, metadataShutdown])
	}

	const startRuntime = (): void => {
		if (stopped || runtime || !hasConsent() || readSessionSink()) return
		setVisitorTracking((config.privacy?.persistVisitorId ?? true) && mayPersistIdentifier())
		const session = (rotateOnNextStart ? rotateSession() : undefined) ?? getSession()
		rotateOnNextStart = false
		// Rolled once per session and persisted on it, so every page load of a
		// session records (or skips) it consistently.
		const sampled = replayEnabled && claimReplaySample(config.replay?.sampleRate ?? 1)
		const next: Runtime = { sink: startEventSink(engineConfig, session.id) }
		runtime = next
		generation = Num.increment(generation)
		const ownGeneration = generation

		if (sampled) {
			void import("./replay.js")
				.then(({ startReplaySession }) => {
					if (stopped || !hasConsent() || generation !== ownGeneration || runtime !== next) {
						return
					}
					next.replay = startReplaySession({
						endpoint: config.endpoint,
						ingestKey: config.ingestKey,
						sdk: CLIENT_SDK_HINT,
						serviceName: config.serviceName,
						environment: config.environment,
						serviceVersion: config.serviceVersion,
						maskAllInputs: engineConfig.maskAllInputs,
						maskAllText: engineConfig.maskAllText,
						isErrorNoise: engineConfig.isErrorNoise,
						canvasFps: config.replay?.canvasFps,
						getIdentity: getCurrentIdentity,
						captureUserEmail: config.privacy?.captureUserEmail,
					})
				})
				.catch(() => {
					// A blocked/lost replay chunk should still leave a useful session row.
					if (
						(config.emitSessionMeta ?? true) &&
						!stopped &&
						hasConsent() &&
						generation === ownGeneration &&
						runtime === next
					) {
						next.metadata = setupStandaloneSession({
							endpoint: config.endpoint,
							ingestKey: config.ingestKey,
							serviceName: config.serviceName,
							environment: config.environment,
							serviceVersion: config.serviceVersion,
							captureUserEmail: config.privacy?.captureUserEmail,
						})
					}
				})
			return
		}

		if (config.emitSessionMeta ?? true) {
			next.metadata = setupStandaloneSession({
				endpoint: config.endpoint,
				ingestKey: config.ingestKey,
				serviceName: config.serviceName,
				environment: config.environment,
				serviceVersion: config.serviceVersion,
				captureUserEmail: config.privacy?.captureUserEmail,
			})
		}
	}

	startRuntime()
	// Consent is page-wide and only tightens: another SDK copy can turn the gate
	// on after this start. Without a gate the listener never fires.
	const stopConsentListener = onConsentChange((allowed) => {
		if (allowed) {
			startRuntime()
			return
		}
		rotateOnNextStart = runtime !== undefined
		clearPendingEvents()
		// Before the teardown: a flush still compressing the chunk then finds nothing to send.
		clearPendingChunk()
		setVisitorTracking(false)
		void stopRuntime(false)
	})

	return {
		stop: async (options) => {
			if (stopped) return
			stopped = true
			stopConsentListener()
			// After the last flush, so the rows it sends still go through the app's sanitizer.
			await stopRuntime(options?.flush ?? true).finally(removeSanitizer)
		},
	}
}
