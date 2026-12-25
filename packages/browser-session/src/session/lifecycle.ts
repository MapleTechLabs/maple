// The one session lifecycle both capture modes run on: `active` row on start,
// heartbeat while visible, `ended` row on hide/rotate/shutdown, and a fresh run
// under the next session after an idle rotation. `startReplaySession` and
// `startMetadataSession` are thin configurations of it — replay additionally
// suspends and resumes the rrweb recorder, which is what `onStart`/`onSuspend`
// are for. Keeping one driver is what stops the two SDKs (and the recorded and
// unrecorded paths within one SDK) from disagreeing about which sessions exist.
import { browserDocument } from "../platform/browser-globals"
import { getActiveSink } from "../events/events-sink"
import type { ResolvedIdentity } from "../identity/identity"
import { buildSessionMetaRow } from "../events/meta-row"
import {
	adoptReplayDecision,
	entryContextOf,
	getSession,
	isSessionExpired,
	nextMetaVersion,
	noteCounts,
	onSessionRotate,
	peekSession,
	resolveBillable,
	type SessionRecord,
} from "./session"
import { claimVisit, touchVisit } from "../identity/visit"
import { IDLE_TIMEOUT_MS } from "./idle"
import { isVisitorIdPersisted } from "../identity/visitor"
import { COOKIELESS_VISITOR_ID, rowVisitorId } from "../identity/row-visitor"

/**
 * How often a visible tab re-posts its `active` row.
 *
 * This is what makes exit page, page views and duration survive a tab killed
 * without an unload beacon — otherwise the only surviving row is the v1 row
 * posted at session start, whose counters are all zero and therefore read as a
 * bounce. 60s is the floor worth using: the table is a ReplacingMergeTree, so
 * every heartbeat is an unmerged part until the next merge. Billing meters only
 * `billable_start == 1 && version == 1` rows, so heartbeats do not double-bill.
 */
const HEARTBEAT_INTERVAL_MS = 60_000

/** The metadata-row fields a lifecycle owner supplies; identical for both modes. */
export interface SessionLifecycleOptions {
	readonly serviceName: string
	readonly environment?: string | undefined
	readonly serviceVersion?: string | undefined
	/** Consulted when metadata rows are posted, so `identify()` works late. */
	readonly getIdentity?: (() => ResolvedIdentity | undefined) | undefined
	/** When false, `identify()`'s email is not sent to the warehouse. */
	readonly captureUserEmail?: boolean | undefined
	/** Trace ids to attach to the session's `ended` row. */
	readonly getTraceIds?: ((sessionId: string) => ReadonlyArray<string>) | undefined
}

/** Why a run is ending, so owners flush the way the exit path allows. */
export interface SessionSuspendOptions {
	/** False only on a consent revoke, which must discard rather than send. */
	readonly flush: boolean
	/** True when the page may be going away and the write needs `keepalive`. */
	readonly keepalive: boolean
}

/** The parts of the lifecycle each capture mode owns. */
export interface SessionLifecycleHooks {
	/**
	 * Whether the rows this owner posts are accompanied by an rrweb recording.
	 * A function when it can change mid-run: a buffered session becomes recorded when an error happens.
	 */
	readonly recorded: boolean | (() => boolean)
	/** Whether this page buffers replay for errors, so a session minted by rotation keeps that decision. */
	readonly buffered?: (() => boolean) | undefined
	/** POST one metadata row. Best-effort — must never throw. */
	readonly post: (row: Record<string, unknown>, keepalive: boolean) => void
	/**
	 * Clicks the owner has counted since the current run started, when it has a
	 * better source than the shared event sink — the rrweb recorder tallies its
	 * own from mouse-interaction events. Omitted or undefined, the sink's delta is used.
	 */
	readonly clicksSinceStart?: (() => number | undefined) | undefined
	/** Start capture for `record`. Runs before the run's first `active` row. */
	readonly onStart?: ((record: SessionRecord) => void) | undefined
	/**
	 * Stop capture. Runs after the run's `ended` row, so tallies read off live
	 * capture are still available to it. The returned promise is what
	 * `shutdown()` awaits. A hook reentering shutdown must do so before its
	 * first await. Later calls join the shutdown that is waiting for this hook.
	 */
	readonly onSuspend?: ((options: SessionSuspendOptions) => Promise<void> | void) | undefined
	/** The lifecycle moved to a new session id (idle rotation). */
	readonly onSessionChange?: ((sessionId: string) => void) | undefined
	/**
	 * Flush capture on a hide that may be the last thing the page does, keeping
	 * it running. When given, a hidden tab pauses rather than ends its run: the
	 * `ended` row still goes out, but showing it again resumes the same capture
	 * instead of restarting it (for replay, a full DOM snapshot per tab switch).
	 */
	readonly onPause?: ((options: { readonly keepalive: boolean }) => Promise<void> | void) | undefined
}

export interface SessionLifecycleHandle {
	readonly sessionId: string
	/** Post a fresh `active` row now, e.g. after the session became recorded. */
	readonly announce: () => void
	readonly shutdown: (options?: { readonly flush?: boolean }) => Promise<void>
}

/**
 * Where the current run is. Running: capture started, `active` posted, heartbeat
 * armed. Paused: tab hidden, `ended` posted, capture kept until `pauseTimer`
 * ends it. Stopped: shut down for good.
 */
type RunState =
	| { readonly _tag: "Idle" }
	| { readonly _tag: "Running"; readonly heartbeat: ReturnType<typeof setInterval> }
	| { readonly _tag: "Paused"; readonly pauseTimer: ReturnType<typeof setTimeout> }
	| { readonly _tag: "Stopped" }

const isHidden = (): boolean => browserDocument()?.visibilityState === "hidden"

/** Session tallies as of one metadata row. */
interface SessionCounts {
	readonly clickCount: number
	readonly pageViews: number
	readonly errorCount: number
}

/**
 * Drive one session's metadata lifecycle. Returns undefined outside a browser;
 * sampling and consent are the caller's decisions.
 */
export function startSessionLifecycle(
	options: SessionLifecycleOptions,
	hooks: SessionLifecycleHooks,
): SessionLifecycleHandle | undefined {
	if (typeof window === "undefined") return undefined

	let current = getSession()
	let state: RunState = { _tag: "Idle" }
	let clickCountBase = 0
	let errorCountBase = 0
	let sinkClickCountAtStart = 0
	let sinkErrorCountAtStart = 0
	/** The later page's session taken over is recorded, whether or not this page can record. */
	let takenOverRecorded = false
	const isRecorded = (): boolean =>
		takenOverRecorded || (typeof hooks.recorded === "function" ? hooks.recorded() : hooks.recorded)

	/**
	 * The persisted record of the session this lifecycle owns.
	 *
	 * `current` fixes only the identity of the run — counters, `lastUrl` and
	 * `lastActivityAt` move underneath it as the page is used, so a row built
	 * from the captured object alone reports the exit path and page views of the
	 * session's *first* page forever. Reading storage back per row keeps them
	 * live, and the id check keeps a rotation from attributing the incoming
	 * session's context to the outgoing session's `ended` row.
	 */
	const liveRecord = (): SessionRecord => {
		const stored = peekSession()
		return stored?.id === current.id ? stored : current
	}

	/**
	 * Re-baseline the cumulative counters against the persisted record.
	 *
	 * The record is what carries counts across a reload and across a hide/resume
	 * cycle (each `ended` row writes them back via `noteCounts`), while live
	 * capture restarts from zero every run — so a run's row is the persisted base
	 * plus what capture has seen since this run began.
	 */
	const rebaseCounts = (record: SessionRecord): void => {
		clickCountBase = record.clickCount ?? 0
		errorCountBase = record.errorCount ?? 0
		// A sink still under the rotated-out id is replaced on its next emit and the
		// new one starts at zero; baselining against the old tallies would hide that many.
		const sink = getActiveSink()
		const own = sink !== undefined && sink.sessionId === record.id
		sinkClickCountAtStart = own ? sink.getClickCount() : 0
		sinkErrorCountAtStart = own ? sink.getErrorCount() : 0
	}

	const countsFor = (record: SessionRecord): SessionCounts => {
		const sink = getActiveSink()
		// A sink published under another id belongs to a session that already
		// rotated past this one; its tallies are not ours to add.
		const sinkMatches = sink !== undefined && sink.sessionId === record.id
		const clicks =
			hooks.clicksSinceStart?.() ?? (sinkMatches ? sink.getClickCount() - sinkClickCountAtStart : 0)
		const errors = sinkMatches ? sink.getErrorCount() - sinkErrorCountAtStart : 0
		const counts: SessionCounts = {
			clickCount: clickCountBase + Math.max(0, clicks),
			errorCount: errorCountBase + Math.max(0, errors),
			pageViews: record.pageViews ?? (sinkMatches ? sink.getPageViews() : 0),
		}
		// Only ever onto this session's own record — a rotation installs the next
		// one between the `ended` row being built and the next post.
		if (peekSession()?.id === record.id) {
			noteCounts({ clickCount: counts.clickCount, errorCount: counts.errorCount })
		}
		return counts
	}

	/** What the last `ended` row carried, so a paused run's teardown re-posts only when it changed. */
	let endedFingerprint: string | undefined

	const post = (status: "active" | "ended", keepalive: boolean, onlyIfChanged = false): void => {
		const record = liveRecord()
		const counts = countsFor(record)
		const traceIds = status === "ended" ? options.getTraceIds?.(record.id) : undefined
		const identity = options.getIdentity?.()
		const recorded = isRecorded()
		const fingerprint = JSON.stringify([
			record.id,
			record.lastUrl,
			counts,
			traceIds,
			identity,
			recorded,
			record.replayTrigger,
		])
		if (onlyIfChanged && fingerprint === endedFingerprint) return
		// Unknown only for a session this document never wrote; a guessed version could lose argMax.
		const version = nextMetaVersion(record.id)
		if (version === undefined) return
		endedFingerprint = status === "ended" ? fingerprint : undefined
		const visitorId = rowVisitorId()
		// Tracking off (or cookieless) means no persisted claim: billing falls back
		// to one charge per session record; the gateway dedupes cookieless visits.
		const persistVisit = visitorId !== "" && visitorId !== COOKIELESS_VISITOR_ID
		const billableStart = resolveBillable(record.id, () => claimVisit(Date.now(), persistVisit))
		touchVisit(record.lastActivityAt, persistVisit)
		hooks.post(
			buildSessionMetaRow({
				sessionId: record.id,
				startedAt: new Date(record.startedAt),
				version,
				status,
				serviceName: options.serviceName,
				identity,
				captureUserEmail: options.captureUserEmail,
				environment: options.environment,
				serviceVersion: options.serviceVersion,
				visitorId,
				// Off the record being posted rather than re-read from storage: the
				// record already carries it, and the two can only disagree.
				visitorIsNew: record.visitorIsNew === true,
				visitorIdPersisted: isVisitorIdPersisted(),
				entry: entryContextOf(record),
				lastUrl: record.lastUrl,
				clickCount: counts.clickCount,
				pageViews: counts.pageViews,
				errorCount: counts.errorCount,
				traceIds,
				recorded,
				replayTrigger: record.replayTrigger,
				billableStart,
			}),
			keepalive,
		)
	}

	/** The one place the run state changes; it disarms the timer of the state being left. */
	const enter = (next: RunState): void => {
		if (state._tag === "Running") clearInterval(state.heartbeat)
		if (state._tag === "Paused") clearTimeout(state.pauseTimer)
		state = next
	}

	const heartbeatTick = (): void => {
		if (typeof document !== "undefined" && document.visibilityState !== "visible") return
		// A visible tab nobody is using still crosses the idle window. Ending the
		// session here is the whole point of that window: heartbeating it instead
		// stretches one abandoned tab into an hours-long session whose duration is
		// wall-clock rather than active time, and whose `ended` row only lands
		// when the tab is finally closed. Dormant is the correct state until real
		// activity rotates the session, which re-arms this lifecycle through the
		// rotation listener below.
		//
		// Expiry is judged on the *persisted* record, not the one captured when
		// the run started: `lastActivityAt` is bumped by user input (and, in the
		// Effect SDK's standalone mode, by spans), and none of those writes reach
		// the captured object.
		if (isSessionExpired(liveRecord())) {
			endIdleRun()
			return
		}
		post("active", false)
	}

	// A synchronous POST hook can shut down the session. Arm each timer before
	// posting so shutdown can disarm it and leave the session stopped.
	const enterRunning = (): void => {
		enter({ _tag: "Running", heartbeat: setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS) })
		post("active", false)
	}

	/** Post `ended` and keep capture until the session would have gone idle, so a hidden tab does not record for long. */
	const enterPaused = (): boolean => {
		const idleIn = liveRecord().lastActivityAt + IDLE_TIMEOUT_MS - Date.now()
		const pauseTimer = setTimeout(endIdleRun, Math.max(0, idleIn) + 1_000)
		const paused = { _tag: "Paused", pauseTimer } as const
		enter(paused)
		post("ended", true)
		// A synchronous POST hook may have resumed or shut down this run.
		return state === paused
	}

	const startRun = (): void => {
		if (state._tag !== "Idle") return
		const record = liveRecord()
		// A session minted by idle rotation mid-page has no sampling decision yet;
		// it takes this page's mode so its later loads agree with it.
		adoptReplayDecision(record.id, isRecorded(), hooks.buffered?.())
		rebaseCounts(record)
		hooks.onStart?.(record)
		if (state._tag !== "Idle") return
		// A run started in a hidden tab (a background span rotating the session)
		// gets no visibilitychange until shown, so it starts paused, as a hide would leave it.
		if (isHidden()) enterPaused()
		else enterRunning()
	}

	const endRun = (
		suspend: SessionSuspendOptions,
		next: RunState = { _tag: "Idle" },
	): Promise<void> | void => {
		const previous = state._tag
		if (previous === "Stopped") return
		enter(next)
		if (previous === "Idle") return
		// A paused run posted `ended` when hidden; re-post only if trace ids or counts moved since.
		if (suspend.flush) post("ended", suspend.keepalive, previous === "Paused")
		return hooks.onSuspend?.(suspend)
	}

	const endIdleRun = (): void => void endRun({ flush: true, keepalive: false })

	const stopRotationListener = onSessionRotate((previous, next) => {
		if (state._tag === "Stopped" || previous.id !== current.id) return
		// Not keepalive: rotation is discovered by activity in a live tab, never on
		// the way out, and the keepalive budget is shared with the unload writes.
		endIdleRun()
		current = next
		takenOverRecorded = false
		hooks.onSessionChange?.(next.id)
		// The replacement record is written by the rotating caller immediately
		// after this listener returns, so defer: the new run's baselines and its
		// `active` row must read that record, not the one being replaced.
		queueMicrotask(() => startRun())
	})

	const onPageHide = (): void => void endRun({ flush: true, keepalive: true })
	const onVisibilityChange = (): void => {
		const doc = browserDocument()
		if (!doc) return
		if (doc.visibilityState === "hidden") {
			const pause = hooks.onPause
			if (!pause) onPageHide()
			else if (state._tag === "Running" && enterPaused()) void pause({ keepalive: true })
			return
		}
		// A page restored from the back/forward cache can find a later page's session stored.
		const stored = peekSession()
		if (stored && stored.id !== current.id) {
			endIdleRun()
			current = stored
			takenOverRecorded = stored.replaySampled === true
			hooks.onSessionChange?.(stored.id)
		}
		// Back in view. The session may have gone idle while hidden — resolving it
		// rotates in that case, and the rotation listener above re-arms under the
		// new id, so this must not resume the expired one.
		if (isSessionExpired(liveRecord())) {
			getSession()
			return
		}
		if (state._tag === "Paused") enterRunning()
		else startRun()
	}

	// `visibilitychange` is fired at the document (and bubbles to the window); a
	// non-DOM embedder gets neither and simply runs without visibility handling.
	const visibilityTarget: EventTarget | undefined =
		typeof document !== "undefined" && typeof document.addEventListener === "function"
			? document
			: typeof globalThis.addEventListener === "function"
				? globalThis
				: undefined
	// `visibilitychange → hidden` is the reliable "leaving" signal on mobile;
	// pagehide covers desktop tab close / navigation. A bfcache restore fires
	// `visibilitychange → visible`, which resumes capture.
	const pageHideTarget: EventTarget | undefined =
		typeof globalThis.addEventListener === "function" ? globalThis : undefined

	startRun()
	visibilityTarget?.addEventListener("visibilitychange", onVisibilityChange)
	pageHideTarget?.addEventListener("pagehide", onPageHide)

	let closing: Promise<void> | undefined
	const shutdown: SessionLifecycleHandle["shutdown"] = async ({ flush = true } = {}) => {
		stopRotationListener()
		visibilityTarget?.removeEventListener("visibilitychange", onVisibilityChange)
		pageHideTarget?.removeEventListener("pagehide", onPageHide)
		await endRun({ flush, keepalive: flush }, { _tag: "Stopped" })
	}

	return {
		get sessionId() {
			return current.id
		},
		announce: () => {
			// While hidden the row already reads `ended`; an update must not reopen it,
			// since no heartbeat or later `ended` would follow.
			if (state._tag === "Running") post("active", false)
			else if (state._tag === "Paused") post("ended", false)
		},
		shutdown: (options) => {
			if (!closing) {
				// A suspend hook can return or await shutdown() while we invoke it.
				// Acknowledge that reentry without making the hook wait for itself.
				closing = Promise.resolve()
				closing = shutdown(options)
			}
			return closing
		},
	}
}
