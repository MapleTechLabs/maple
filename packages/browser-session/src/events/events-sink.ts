import { startBaselineCapture } from "../capture/baseline"
import { formatCHDateTime } from "./meta-row"
import type { IngestConfig } from "../platform/transport"
import type { SessionEventsPart } from "../platform/transport"
import { postSessionEventParts } from "../platform/transport"
import { approximateSize } from "../platform/approximate-size"
import { patchMethod } from "../capture/patch"
import { markActivity, noteNavigation } from "../session/session"
import { activeTraceId } from "./trace-id"
import { rowVisitorId } from "../identity/row-visitor"
import { scrubUrl } from "../platform/url-privacy"

/**
 * A distilled, structured session event. Sparse: only the fields relevant to
 * `type` are set. `timestamp`, `url`, and `traceId` are filled in by the sink
 * if a producer omits them, so producers only set what they actually know.
 *
 * `custom` is the host app's own `track(name, props)`: `message` carries the
 * event name and `attrs` the properties. The gateway enforces this same set.
 * An undefined field means unknown, the same as a missing one: producers pass what the browser gave.
 */
export interface SessionEvent {
	type: "navigation" | "click" | "input" | "console" | "network" | "error" | "custom"
	timestamp?: number | undefined
	url?: string | undefined
	traceId?: string | undefined
	level?: string | undefined
	message?: string | undefined
	targetSelector?: string | undefined
	targetText?: string | undefined
	net?: { method: string; url: string; status: number; durationMs: number }
	errorStack?: string | undefined
	attrs?: Record<string, string>
}

type SessionEventListener = (ev: SessionEvent) => void

/** On `globalThis` like the sink: every bundled copy of this module must see the same listeners. */
const LISTENERS_KEY = "__MAPLE_SESSION_EVENT_LISTENERS__"

function listeners(): Set<SessionEventListener> {
	const global = globalThis as typeof globalThis & Record<string, Set<SessionEventListener> | undefined>
	let set = global[LISTENERS_KEY]
	if (!set) {
		set = new Set()
		global[LISTENERS_KEY] = set
	}
	return set
}

/** Observe every event the live sink records, e.g. for an error's breadcrumb trail. Returns an unsubscribe. */
export function onSessionEvent(listener: SessionEventListener): () => void {
	listeners().add(listener)
	return () => listeners().delete(listener)
}

const FLUSH_INTERVAL_MS = 5_000
/** Small enough that the batch a page leaves with usually fits the shared keepalive budget. */
const FLUSH_BYTES = 32 * 1024
/** Ceiling on buffered events while ingest asks to back off; the oldest go first. */
const MAX_BUFFER_BYTES = 256 * 1024
/** Pause after ingest asks for a retry (429, 5xx), doubling per answer in a row up to the cap. */
const RETRY_BACKOFF_MS = 5_000
const MAX_RETRY_BACKOFF_MS = 60_000
/** Identical error rows kept per window: an error thrown every frame is one row, not sixty a second. */
const MAX_REPEATED_ERRORS = 5
const REPEATED_ERROR_WINDOW_MS = 60_000
/** Event types a person causes. Only these keep a session from going idle. */
const USER_EVENTS: ReadonlySet<SessionEvent["type"]> = new Set(["navigation", "click", "input", "custom"])
/** Events across which an in-flight POST can fail although ingest stored it. */
const PAGE_TRANSITIONS = ["beforeunload", "pagehide", "visibilitychange"]

export { setActiveTraceIdProvider } from "./trace-id"

export interface SessionEventSink {
	/** Session currently receiving newly emitted rows. */
	readonly sessionId: string
	emit: (ev: SessionEvent) => void
	flush: (keepalive?: boolean) => Promise<void>
	stop: () => void
	/** Navigations seen this session — becomes `page_views` on the metadata row. */
	getPageViews: () => number
	/** Clicks seen by the distilled capture listeners for this sink. */
	getClickCount: () => number
	/**
	 * Errors seen this session — becomes `error_count`, which is what the
	 * Sessions UI's "has errors" filter tests. Counts uncaught errors and
	 * rejections plus `console.error`, since both are errors the user hit.
	 */
	getErrorCount: () => number
	/** True for URLs belonging to our own ingest endpoint (self-capture guard). */
	ignoreUrl: (url: string) => boolean
}

/** An event as buffered: `emit` has filled in when and where it happened. */
type StampedEvent = SessionEvent & { readonly timestamp: number; readonly url: string }

interface BufferedEvent {
	readonly ev: StampedEvent
	readonly seq: number
}

/**
 * The sink is a per-session singleton, published on `globalThis` rather than a
 * module-level variable.
 *
 * Two consumers can end up with separate copies of this module in one page (an
 * app bundling both `@maple-dev/browser` and the Effect SDK, or a
 * lazily-imported replay chunk). Two sinks would mean two `seq` counters
 * starting at 0, and `Seq` is part of the `session_events` sorting key — the
 * rows would collide. One global owner avoids that.
 */
const SINK_KEY = "__MAPLE_SESSION_EVENT_SINK__"

interface SinkHolder {
	sessionId: string
	sink: SessionEventSink
	/**
	 * Stop the sink and pass every row it still holds, now or once its POSTs answer, to `heir`.
	 * Absent on a holder published by an SDK copy that predates it.
	 */
	retire?: (heir: Heir) => void
	/** Endpoint and key the rows were collected for: a heir must post to the same one. */
	channel?: string
}

type Row = Record<string, unknown>

/**
 * What a rotated-out sink still owes ingest, with the backoff ingest asked of it.
 * `unsent` rows were never attempted, so they keep their one retry.
 */
interface Leftovers {
	readonly retry: ReadonlyArray<Row>
	readonly resend: ReadonlyArray<Row>
	readonly unsent: ReadonlyArray<Row>
	readonly retryAt: number
	readonly retriesInARow: number
}

type Heir = (leftovers: Leftovers) => void

/**
 * `Stopping`: stopped, with POSTs still in flight whose unsent rows go to `heir`
 * (the next session's sink), or are dropped when there is none. `Stopped` keeps
 * its heir to forward a rotated-out predecessor's late rows. Nothing is ever
 * re-queued on a stopped sink: no flush would send it.
 */
type Lifecycle =
	| { readonly _tag: "Running" }
	| { readonly _tag: "Stopping"; readonly heir: Heir | undefined }
	| { readonly _tag: "Stopped"; readonly heir: Heir | undefined }

/** Rows only ever leave on the channel that collected them, never another init's tenant. */
function channelOf(config: IngestConfig): string {
	return JSON.stringify([config.endpoint, config.ingestKey ?? ""])
}

function holder(): Record<string, SinkHolder | undefined> {
	return globalThis as typeof globalThis & Record<string, SinkHolder | undefined>
}

/** The live sink, if one has been started. */
export function getActiveSink(): SessionEventSink | undefined {
	return holder()[SINK_KEY]?.sink
}

/**
 * Start (or reuse) the distilled-event sink for a session.
 *
 * Runs on **every** page load, not just sampled-for-replay ones: page views and
 * `track()` calls are the analytics substrate, and gating them behind replay
 * sampling would make unique visitors and top pages a sample rather than a
 * count. The rrweb recorder stays sampled — it is the expensive part.
 */
export function startEventSink(config: IngestConfig, sessionId: string): SessionEventSink {
	const existing = holder()[SINK_KEY]
	if (existing && existing.sessionId === sessionId) return existing.sink

	let lifecycle: Lifecycle = { _tag: "Running" }
	/** POSTs of either kind awaiting an answer: `Stopping` becomes `Stopped` once they all have. */
	let postsInFlight = 0
	let buffer: BufferedEvent[] = []
	let bufferBytes = 0
	// Rows whose POST got no response. The next non-keepalive flush sends them
	// once more, unchanged, so this only holds what failed since the previous
	// one. An unload drops them; a session rotation hands them to the next sink.
	let retry: Array<Row> = []
	// Rows ingest answered 429 or 5xx for: certainly not stored, so unlike `retry`
	// they may ride a keepalive flush and survive `pagehide`. Also sent once more.
	let resend: Array<Row> = []
	/** A predecessor's rows that were never attempted: sent as first attempts, ahead of `buffer`. */
	let inherited: Array<Row> = []
	/** The one non-keepalive POST in flight, and whether a flush was asked for meanwhile. */
	let inFlight: Promise<void> | undefined
	let flushAgain = false
	let retryAt = 0
	let retriesInARow = 0
	/** Ingest refused this page's key or plan: nothing more is buffered. */
	let refused = false
	const repeatedErrors = new Map<string, { count: number; since: number }>()
	let seq = 0
	let pageViews = 0
	let clickCount = 0
	let errorCount = 0

	// `session_events` has no dedup, so a row sent twice is counted twice, and a
	// POST cut off by the page going away rejects even when ingest stored it.
	// `flush` therefore re-queues nothing that was in flight across a hide, show
	// or unload. `beforeunload` is counted because a navigation can abort the
	// POST as soon as it starts, long before `pagehide`; it never prevents the
	// unload, and it keeps the queue since the navigation may be cancelled.
	// `pagehide` drops the queue: what is in it may already be stored.
	let pageTransitions = 0
	const onPageTransition = (event: Event): void => {
		pageTransitions++
		// `resend` stays: ingest answered those, so they were certainly not stored.
		if (event.type === "pagehide") retry = []
	}
	// `visibilitychange` is fired at the document and bubbles to the window.
	const pageTarget = typeof globalThis.addEventListener === "function" ? globalThis : undefined
	for (const type of PAGE_TRANSITIONS) pageTarget?.addEventListener(type, onPageTransition)

	/** Re-queue rows a POST did not get stored: here while running, else to the heir. */
	const requeue = (rows: {
		readonly retry: ReadonlyArray<Row>
		readonly resend: ReadonlyArray<Row>
	}): void => {
		if (lifecycle._tag === "Running") {
			retry = [...rows.retry, ...retry]
			resend = [...rows.resend, ...resend]
		} else if (
			lifecycle._tag === "Stopping" &&
			(rows.retry.length + rows.resend.length > 0 || backingOff())
		) {
			lifecycle.heir?.({ ...rows, unsent: [], retryAt, retriesInARow })
		}
	}

	const backingOff = (): boolean => Date.now() < retryAt

	// A POST still in flight needs the page transitions counted until it answers.
	const detachPageTarget = (): void => {
		for (const type of PAGE_TRANSITIONS) pageTarget?.removeEventListener(type, onPageTransition)
	}

	const stopWith = (heir: Heir | undefined): void => {
		if (lifecycle._tag !== "Running") return
		lifecycle = postsInFlight > 0 ? { _tag: "Stopping", heir } : { _tag: "Stopped", heir }
		if (lifecycle._tag === "Stopped") detachPageTarget()
		// What has not been sent yet is the heir's to send, under the same backoff.
		const unsent = [...inherited, ...buffer.map(({ ev, seq }) => toRow(config, sessionId, ev, seq))]
		// The backoff goes along even with no rows: ingest asked the page, not this sink, to wait.
		if (heir && (retry.length + resend.length + unsent.length > 0 || backingOff()))
			heir({ retry, resend, unsent, retryAt, retriesInARow })
		inherited = []
		buffer = []
		bufferBytes = 0
		retry = []
		resend = []
	}

	const send = async (keepalive: boolean): Promise<void> => {
		if (lifecycle._tag !== "Running") return
		// None while backing off; the page leaving overrides it.
		if (!keepalive && backingOff()) return
		const fresh = [...inherited, ...buffer.map(({ ev, seq }) => toRow(config, sessionId, ev, seq))]
		// Rows that got no answer never ride a keepalive flush: on the way out there
		// is no telling a lost batch from one whose answer the page did not wait for.
		const rows = keepalive ? [...resend, ...fresh] : [...retry, ...resend, ...fresh]
		if (rows.length === 0) return
		if (!keepalive) retry = []
		resend = []
		inherited = []
		buffer = []
		bufferBytes = 0
		const transitionsAtSend = pageTransitions
		postsInFlight++
		const parts = await postSessionEventParts(config, rows, keepalive)
		settle(parts, fresh, keepalive, transitionsAtSend)
		postAnswered()
	}

	/** `Stopping` ends with the last POST's answer. */
	const postAnswered = (): void => {
		postsInFlight--
		if (lifecycle._tag !== "Stopping" || postsInFlight > 0) return
		lifecycle = { _tag: "Stopped", heir: lifecycle.heir }
		detachPageTarget()
	}

	const settle = (
		parts: ReadonlyArray<SessionEventsPart<Row>>,
		fresh: ReadonlyArray<Row>,
		keepalive: boolean,
		transitionsAtSend: number,
	): void => {
		if (parts.some(({ outcome }) => outcome === "refused")) {
			refused = true
			buffer = []
			bufferBytes = 0
			retry = []
			inherited = []
			return
		}
		if (parts.some(({ outcome }) => outcome === "retry")) {
			retriesInARow++
			retryAt = Date.now() + Math.min(MAX_RETRY_BACKOFF_MS, RETRY_BACKOFF_MS * 2 ** (retriesInARow - 1))
		} else {
			retriesInARow = 0
		}
		// Only the rows on their first attempt, and only from the parts that were
		// not stored: a split keepalive batch can be half accepted. An unreachable
		// endpoint must not turn into a POST every interval. A 429/5xx was not stored.
		const firstAttempt = new Set(fresh)
		const firstIn = (answer: SessionEventsPart<Row>["outcome"]): Array<Row> =>
			parts.flatMap(({ outcome, rows }) =>
				outcome === answer ? rows.filter((row) => firstAttempt.has(row)) : [],
			)
		const failed = !keepalive && pageTransitions === transitionsAtSend ? firstIn("failed") : []
		requeue({ retry: failed, resend: firstIn("retry") })
	}

	/** Take over a rotated-out sink's rows; ahead of this sink's own, they are older. */
	const adopt: Heir = (leftovers) => {
		// Rotated again meanwhile: the rows go on to this sink's own heir.
		if (lifecycle._tag !== "Running") {
			lifecycle.heir?.(leftovers)
			return
		}
		retry = [...leftovers.retry, ...retry]
		resend = [...leftovers.resend, ...resend]
		inherited = [...leftovers.unsent, ...inherited]
		retryAt = Math.max(retryAt, leftovers.retryAt)
		retriesInARow = Math.max(retriesInARow, leftovers.retriesInARow)
		void flush()
	}

	// One POST at a time: an error loop filling the buffer every few hundred
	// milliseconds queues one follow-up flush rather than a request per fill.
	const flush = (keepalive = false): Promise<void> => {
		if (keepalive) return send(true)
		if (inFlight) {
			flushAgain = true
			return inFlight
		}
		const run = async (): Promise<void> => {
			try {
				do {
					flushAgain = false
					await send(false)
				} while (flushAgain)
			} finally {
				inFlight = undefined
			}
		}
		inFlight = run()
		return inFlight
	}

	/** Whether `ev` repeats an error already sent `MAX_REPEATED_ERRORS` times this window. */
	const isRepeatedError = (ev: SessionEvent): boolean => {
		if (ev.type !== "error" && !(ev.type === "console" && ev.level === "error")) return false
		const key = `${ev.type}|${ev.message ?? ""}|${(ev.errorStack ?? "").slice(0, 500)}`
		const now = Date.now()
		const seen = repeatedErrors.get(key)
		if (!seen || now - seen.since > REPEATED_ERROR_WINDOW_MS) {
			if (repeatedErrors.size >= 100) repeatedErrors.clear()
			repeatedErrors.set(key, { count: 1, since: now })
			return false
		}
		seen.count++
		return seen.count > MAX_REPEATED_ERRORS
	}

	const emit = (ev: SessionEvent): void => {
		// Activity is the rotation boundary. Resolve it before assigning the row an
		// id; if the previous session expired, hand the event to a fresh sink
		// instead of reviving the old record and continuing its seq counter.
		// Console, network and errors are not activity: on an idle page they
		// neither revive nor rotate its session, so a polling dashboard goes quiet.
		const session = markActivity(USER_EVENTS.has(ev.type) ? "input" : "passive")
		if (session === null) return
		if (session && session.id !== sessionId) {
			const nextSink = startEventSink(config, session.id)
			// Starting the replacement sink emits its initial navigation. Replaying
			// the navigation that discovered the rotation would count the same page
			// twice; every other event still belongs to the new session.
			if (ev.type !== "navigation") nextSink.emit(ev)
			return
		}
		// Counted here rather than in each producer so every event type is
		// tallied on one path, and the totals survive the buffer being flushed.
		if (ev.type === "navigation") {
			pageViews++
			noteNavigation(ev.url ?? (typeof location !== "undefined" ? location.href : ""))
		} else if (ev.type === "click") clickCount++
		else if (ev.type === "error" || (ev.type === "console" && ev.level === "error")) errorCount++
		if (refused || isRepeatedError(ev)) return
		// Stamped now, not when the row is built: a flush can run a minute later, on
		// another page of the app and outside the span that was active.
		const stamped: StampedEvent = {
			...ev,
			timestamp: ev.timestamp ?? Date.now(),
			url: ev.url ?? (typeof location !== "undefined" ? location.href : ""),
			traceId: ev.traceId ?? activeTraceId(),
		}
		buffer.push({ ev: stamped, seq: seq++ })
		bufferBytes += approximateSize(stamped)
		while (bufferBytes > MAX_BUFFER_BYTES && buffer.length > 1) {
			const dropped = buffer.shift()
			if (dropped) bufferBytes -= approximateSize(dropped.ev)
		}
		if (bufferBytes >= FLUSH_BYTES) void flush()
		for (const listener of listeners()) {
			// A listener must never break capture.
			try {
				listener(stamped)
			} catch {}
		}
	}

	const flushTimer = setInterval(() => void flush(), FLUSH_INTERVAL_MS)
	let stopNavigation = (): void => {}
	let stopBaselineCapture = (): void => {}

	const sink: SessionEventSink = {
		sessionId,
		emit,
		flush,
		stop: () => retire(undefined),
		getPageViews: () => pageViews,
		getClickCount: () => clickCount,
		getErrorCount: () => errorCount,
		ignoreUrl: (url: string) => url.startsWith(`${config.endpoint}/v1/`),
	}

	function retire(heir: Heir | undefined): void {
		stopWith(heir)
		clearInterval(flushTimer)
		stopNavigation()
		stopBaselineCapture()
		if (holder()[SINK_KEY]?.sink === sink) holder()[SINK_KEY] = undefined
	}

	// Published before anything is emitted: a listener's `track()` during the initial
	// navigation must reach this sink, not the predecessor, which would rotate again.
	const channel = channelOf(config)
	holder()[SINK_KEY] = { sessionId, sink, retire, channel }
	// A rotated session's sink hands its tail to this one, which sends it under
	// the backoff ingest asked for rather than dropping it on a stopped sink.
	if (existing?.retire && existing.channel === channel) existing.retire(adopt)
	else if (existing) {
		// An older SDK copy's sink, or another channel's: it flushes and stops on its own.
		void existing.sink.flush()
		existing.sink.stop()
	}

	// Navigation is observed by the sink rather than by a capture module: page
	// views have to be counted even when replay is unsampled, and one owner of
	// the history patch avoids double-counting SPA transitions.
	stopNavigation = installNavigationObserver((url) => {
		emit({ type: "navigation", url })
	})
	// Errors and clicks are counted on the same terms, and for the same reason:
	// see `startBaselineCapture`. Console and network capture stay on the sampled
	// replay path.
	stopBaselineCapture = startBaselineCapture(emit, config.maskAllText, config.isErrorNoise)
	// A listener may have stopped this sink during its initial navigation, before these existed.
	if (lifecycle._tag !== "Running") {
		stopNavigation()
		stopBaselineCapture()
	}
	drainPending(sink)
	return sink
}

/**
 * Watch page views: the initial load, every SPA navigation (history pushState/replaceState,
 * popstate, hashchange) and a return from the back/forward cache, which loads nothing.
 */
function installNavigationObserver(onNavigate: (url: string) => void): () => void {
	if (typeof window === "undefined" || typeof history === "undefined") return () => {}
	let lastUrl = ""
	const emitNav = (): void => {
		const url = location.href
		// SPA frameworks often replaceState repeatedly with the same URL; dedupe.
		if (url === lastUrl) return
		lastUrl = url
		onNavigate(url)
	}

	emitNav() // initial page view

	// A sink started as the page came back counted that view already: it never saw the page leave.
	let hasLeft = false
	const onPageHide = (): void => {
		hasLeft = true
	}
	const onPageShow = (event: PageTransitionEvent): void => {
		if (!event.persisted || !hasLeft) return
		hasLeft = false
		lastUrl = ""
		emitNav()
	}

	// One wrapper per page (see `patchMethod`): a router or another SDK that
	// wrapped history after us keeps working when this sink stops.
	const hooks = { emitNav }
	// Callers that grab `history.pushState` off the object and invoke it
	// detached (or with something that isn't a History) would otherwise make the
	// native method throw "Illegal invocation" from inside our wrapper, turning a
	// working navigation into an unhandled rejection blamed on the SDK.
	const receiver = (self: unknown): History => (self instanceof History ? self : history)
	const wrapHistory = (
		original: History["pushState"],
		current: () => typeof hooks | undefined,
	): History["pushState"] =>
		function (this: unknown, ...args) {
			const result = original.apply(receiver(this), args)
			current()?.emitNav()
			return result
		}
	const unpatch = [
		patchMethod(history, "pushState", hooks, wrapHistory),
		patchMethod(history, "replaceState", hooks, wrapHistory),
	]
	window.addEventListener("popstate", emitNav)
	window.addEventListener("hashchange", emitNav)
	window.addEventListener("pagehide", onPageHide)
	window.addEventListener("pageshow", onPageShow)

	return () => {
		for (const off of unpatch) off()
		window.removeEventListener("popstate", emitNav)
		window.removeEventListener("hashchange", emitNav)
		window.removeEventListener("pagehide", onPageHide)
		window.removeEventListener("pageshow", onPageShow)
	}
}

// `track()` is a public API, so an app will call it from a click handler that
// fires before the SDK finished initializing (or before the lazily-imported
// replay chunk landed). Queue those instead of dropping them. Lives on
// globalThis for the same reason the sink does: one queue per page, not one per
// bundled copy of this module.

const PENDING_KEY = "__MAPLE_SESSION_EVENT_PENDING__"

const MAX_PENDING_EVENTS = 100
const MAX_PENDING_BYTES = 64 * 1024

interface PendingState {
	events: SessionEvent[]
	bytes: number
	warned: boolean
}

function pending(): PendingState {
	const global = globalThis as typeof globalThis & Record<string, PendingState | undefined>
	let state = global[PENDING_KEY]
	if (!state) {
		state = { events: [], bytes: 0, warned: false }
		global[PENDING_KEY] = state
	}
	return state
}

/**
 * Buffer an event until a sink exists. Drops oldest-first at the cap: an app
 * that calls `track()` in a loop before init should not be able to grow this
 * without bound.
 */
export function queuePending(ev: SessionEvent): void {
	const state = pending()
	state.events.push(ev)
	state.bytes += approximateSize(ev)
	while (
		state.events.length > MAX_PENDING_EVENTS ||
		(state.bytes > MAX_PENDING_BYTES && state.events.length > 1)
	) {
		const dropped = state.events.shift()
		if (!dropped) break
		state.bytes -= approximateSize(dropped)
		if (!state.warned) {
			state.warned = true
			console.warn(
				"[maple] dropping session events queued before init — call Maple.init/identify earlier, " +
					"or track() less before the SDK is ready.",
			)
		}
	}
}

/** Discard events captured before a consent-gated SDK was configured. */
export function clearPendingEvents(): void {
	const state = pending()
	state.events = []
	state.bytes = 0
}

/** Hand everything queued before init to the sink, oldest first. */
function drainPending(sink: SessionEventSink): void {
	const state = pending()
	if (state.events.length === 0) return
	const queued = state.events
	state.events = []
	state.bytes = 0
	for (const ev of queued) sink.emit(ev)
}

/**
 * Map an internal event to the snake_case ingest row (org_id is added server-side).
 *
 * Identity is resolved here, at flush time: it is the person key funnels group
 * on, and reading it late means an `identify()` that lands shortly after init
 * still stamps the initial page view. `visitor_id` follows `rowVisitorId()`, the
 * same rule the metadata row applies: `""` when refused, the sentinel when cookieless. Time, URL and trace id were stamped by `emit`.
 */
function toRow(
	config: IngestConfig,
	sessionId: string,
	ev: StampedEvent,
	seq: number,
): Record<string, unknown> {
	const identity = config.getIdentity?.()
	return {
		session_id: sessionId,
		visitor_id: rowVisitorId(),
		user_id: identity?.id ?? "",
		group_id: identity?.groupId ?? "",
		timestamp: formatCHDateTime(new Date(ev.timestamp)),
		seq,
		type: ev.type,
		url: scrubUrl(ev.url),
		trace_id: ev.traceId ?? "",
		level: ev.level ?? "",
		message: ev.message ?? "",
		target_selector: ev.targetSelector ?? "",
		target_text: ev.targetText ?? "",
		net_method: ev.net?.method ?? "",
		net_url: ev.net ? scrubUrl(ev.net.url) : "",
		net_status: ev.net?.status ?? 0,
		net_duration_ms: ev.net?.durationMs ?? 0,
		error_stack: ev.errorStack ?? "",
		attributes: ev.attrs ?? {},
	}
}

/** Test seam — drops the global sink and pending queue. */
export function resetSinkForTests(): void {
	const existing = holder()[SINK_KEY]
	if (existing) existing.sink.stop()
	holder()[SINK_KEY] = undefined
	const global = globalThis as typeof globalThis & Record<string, PendingState | undefined>
	global[PENDING_KEY] = undefined
}
