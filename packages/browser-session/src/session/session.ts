import { hasConsent } from "../identity/consent"
import { claimNewVisitor } from "../identity/visitor"
import { isStringRecord, parseJsonObject } from "../platform/json"
import { mayUseStorage } from "../platform/persistence"
import { scrubUrl } from "../platform/url-privacy"
import { randomUuid } from "../platform/uuid"
import { IDLE_TIMEOUT_MS } from "./idle"

const STORAGE_KEY = "maple.session"

/** Hard cap on a single session's lifetime regardless of activity. */
const MAX_SESSION_MS = 24 * 60 * 60_000
/**
 * The activity path runs per span creation (`getSessionId`) and per captured
 * user input (`markActivity`: clicks, typing, scrolling, mouse movement);
 * persisting the bump on every call would hammer sessionStorage for no benefit
 * — rotation correctness only needs sub-idle-timeout granularity.
 */
const ACTIVITY_TOUCH_THROTTLE_MS = 5_000

/**
 * A bounded browser session. Persisted in sessionStorage so it survives reloads
 * *within* a tab, but rotated once activity has been idle past `IDLE_TIMEOUT_MS`
 * (or the session is older than `MAX_SESSION_MS`) — the same activity-window
 * model PostHog uses. Bounding the session is what keeps a tab left open for
 * hours from collapsing into one giant replay whose wall-clock length dwarfs the
 * actual active time.
 */
export interface SessionRecord {
	id: string
	/** epoch ms — session start, stable across reloads within the window. */
	startedAt: number
	/** epoch ms — bumped on activity; drives idle rotation. */
	lastActivityAt: number
	/**
	 * Next replay chunk seq — monotonic across reloads so blobs never collide.
	 * Only `@maple-dev/browser`'s replay recorder consumes it, but it is part of
	 * the persisted record shape every writer must preserve: `readRecord`
	 * rejects records where it is missing.
	 */
	chunkSeq: number
	/**
	 * Last session-metadata row version issued for this session. The backend
	 * resolves each field with `argMax(field, Version)`, so versions must be
	 * strictly increasing across every writer (either SDK, across reloads and
	 * hide/resume cycles) for the latest row to win. Optional for
	 * backwards-compat with records written before it existed — those already
	 * used versions 1 (active) and 2 (ended), so the absent case resumes at 2.
	 */
	metaVersion?: number
	/**
	 * Whether this session won its visit claim (`identity/visit.ts`). Settled on
	 * the first metadata row and persisted, so a reload never re-claims and every
	 * row of the session reports the same `billable_start`.
	 */
	billable?: boolean

	// All optional: `readRecord`'s validator deliberately still accepts records
	// written by older SDKs, which have none of these.
	//
	// Entry fields are captured once, in `freshRecord`, and then never change —
	// so they are identical on every metadata row version, which matters because
	// ReplacingMergeTree replaces the whole row rather than merging fields.

	/** Full URL of the first page of this session. */
	entryUrl?: string
	/** `document.referrer` as seen on that first page. */
	entryReferrer?: string
	/** utm_* query params from the entry URL. */
	utm?: Record<string, string>
	/**
	 * Whether the visitor id was minted when this session started.
	 *
	 * Persisted rather than re-derived per metadata row because "new" is a fact
	 * about the session, not about the page load: the flag lives in memory, a
	 * reload clears it, and the backend is a ReplacingMergeTree that keeps the
	 * *latest* row wholesale — so a re-derived value would silently rewrite a
	 * new visitor's session into a returning one on the first refresh.
	 */
	visitorIsNew?: boolean
	/** Most recent URL seen — becomes `exit_path`. */
	lastUrl?: string
	/** Navigations seen this session. `<= 1` is a bounce. */
	pageViews?: number
	clickCount?: number
	errorCount?: number
	/**
	 * Whether this session records replay. Decided once per session, not per
	 * page load: re-rolling on every load split one session into recorded and
	 * unrecorded pages, and the latest metadata row (which wins) could label a
	 * recorded session "Not recorded".
	 */
	replaySampled?: boolean
	/** Whether an unsampled session buffers replay in memory, uploading it only if an error happens. */
	replayBuffered?: boolean
	/** Set once an error turned a buffered session into a recorded one. */
	replayTrigger?: "error"
	/**
	 * Set once recording stopped for good (ingest's size ceiling, or a DOM too
	 * large to snapshot), so a reload or a show does not snapshot again for nothing.
	 */
	replayHalted?: boolean
}

/** Optional keys carrying a plain number. Absent is fine; wrongly typed is not. */
const OPTIONAL_NUMBERS = ["metaVersion", "pageViews", "clickCount", "errorCount"] as const
/** Optional keys carrying a plain string. */
const OPTIONAL_STRINGS = ["entryUrl", "entryReferrer", "lastUrl"] as const

/**
 * Validate a persisted session record. Deliberately still accepts records
 * written by older SDKs, which have none of the optional fields — see the
 * `SessionRecord` field comments.
 *
 * Returns `undefined` rather than throwing: the sole caller treats a corrupt
 * record exactly as it treats unreadable storage.
 */
function parseSessionRecord(raw: string): SessionRecord | undefined {
	const value = parseJsonObject(raw)
	if (!value) return undefined

	const { id, startedAt, lastActivityAt, chunkSeq } = value
	if (
		typeof id !== "string" ||
		typeof startedAt !== "number" ||
		typeof lastActivityAt !== "number" ||
		typeof chunkSeq !== "number"
	) {
		return undefined
	}

	// Rebuilt key by key rather than spread, so an unknown key written by a
	// newer SDK is dropped instead of riding along into the typed record.
	const record: SessionRecord = { id, startedAt, lastActivityAt, chunkSeq }

	for (const key of OPTIONAL_NUMBERS) {
		const entry = value[key]
		if (entry === undefined) continue
		if (typeof entry !== "number") return undefined
		record[key] = entry
	}
	for (const key of OPTIONAL_STRINGS) {
		const entry = value[key]
		if (entry === undefined) continue
		if (typeof entry !== "string") return undefined
		record[key] = entry
	}
	if (value.visitorIsNew !== undefined) {
		if (typeof value.visitorIsNew !== "boolean") return undefined
		record.visitorIsNew = value.visitorIsNew
	}
	if (value.billable !== undefined) {
		if (typeof value.billable !== "boolean") return undefined
		record.billable = value.billable
	}
	if (value.replaySampled !== undefined) {
		if (typeof value.replaySampled !== "boolean") return undefined
		record.replaySampled = value.replaySampled
	}
	if (value.replayBuffered !== undefined) {
		if (typeof value.replayBuffered !== "boolean") return undefined
		record.replayBuffered = value.replayBuffered
	}
	if (value.replayHalted !== undefined) {
		if (typeof value.replayHalted !== "boolean") return undefined
		record.replayHalted = value.replayHalted
	}
	// An unknown trigger (from a newer SDK) is dropped, not fatal: rejecting the record would split the session.
	if (value.replayTrigger === "error") record.replayTrigger = value.replayTrigger
	if (value.utm !== undefined) {
		if (!isStringRecord(value.utm)) return undefined
		record.utm = value.utm
	}
	return record
}

/** The immutable acquisition context of a session. */
export interface EntryContext {
	readonly entryUrl: string
	readonly referrer: string
	readonly utm: Record<string, string>
}

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const

/** In-memory fallback when sessionStorage is unavailable (private mode). */
let ephemeral: SessionRecord | undefined
/**
 * The Storage `ephemeral` was last written to. When the key vanishes from that
 * same Storage (a host app's `sessionStorage.clear()` on logout), the in-memory
 * copy is still this tab's session; a different Storage object is not ours.
 */
let ephemeralStorage: Storage | undefined
/**
 * Set while sessionStorage writes throw. On quota exhaustion reads still work,
 * so the stored copy is a frozen snapshot: `metaVersion` pinned at 1 billed
 * every heartbeat as a new session. Keep this separate from the read try/catch.
 */
let writesFailed = false
/**
 * The raw record last read from storage and what it parsed to. The session is
 * resolved per span and per replay input event, between which the stored string
 * rarely changes: an unchanged one is not parsed and validated again.
 */
let lastParsed: { readonly raw: string; readonly record: SessionRecord | undefined } | undefined

export type SessionRotationListener = (previous: SessionRecord, next: SessionRecord) => void
const rotationListeners = new Set<SessionRotationListener>()

/**
 * Read the entry URL/referrer/UTM of the current page.
 *
 * Guarded for non-DOM runtimes: `freshRecord` is reachable from `markActivity`,
 * which runs outside a DOM, so this must not assume `location`/`document` exist.
 */
function readEntryContext(): Partial<SessionRecord> {
	if (typeof window === "undefined" || typeof location === "undefined") return {}
	const utm: Record<string, string> = {}
	try {
		const params = new URLSearchParams(location.search)
		for (const key of UTM_KEYS) {
			const value = params.get(key)?.trim()
			// Bounded because UtmSource/Medium/Campaign are LowCardinality columns.
			if (value) utm[key] = value.slice(0, 128)
		}
	} catch {
		// Malformed query string — no UTM, not a failure.
	}
	const href = scrubUrl(location.href)
	return {
		entryUrl: href,
		entryReferrer: typeof document !== "undefined" ? scrubUrl(document.referrer) : "",
		utm,
		lastUrl: href,
		pageViews: 0,
		clickCount: 0,
		errorCount: 0,
	}
}

function freshRecord(now: number): SessionRecord {
	return {
		id: randomUuid(),
		startedAt: now,
		lastActivityAt: now,
		chunkSeq: 0,
		metaVersion: 0,
		// Claimed once, at session creation, so exactly one session per minted
		// visitor id is the "new visitor" one — and so a reload, which re-derives
		// nothing, cannot downgrade it.
		visitorIsNew: claimNewVisitor(),
		...readEntryContext(),
	}
}

function readRecord(): SessionRecord | undefined {
	if (!mayUseStorage() || (writesFailed && ephemeral)) return ephemeral
	try {
		const storage = window.sessionStorage
		const raw = storage.getItem(STORAGE_KEY)
		// Cleared under us: minting here would orphan the running recorder and lifecycle.
		if (!raw) return storage === ephemeralStorage ? ephemeral : undefined
		if (lastParsed?.raw !== raw) lastParsed = { raw, record: parseSessionRecord(raw) }
		// A corrupt record falls back to the in-memory copy, exactly as an
		// unreadable sessionStorage does — it is the same loss of the durable copy.
		// A copy, so no caller can change what the next read of the same string returns.
		return lastParsed.record ? { ...lastParsed.record } : ephemeral
	} catch {
		return ephemeral
	}
}

function writeRecord(record: SessionRecord): void {
	ephemeral = record
	rememberCounters(record)
	if (!mayUseStorage()) return
	try {
		const storage = window.sessionStorage
		ephemeralStorage = storage
		storage.setItem(STORAGE_KEY, JSON.stringify(record))
		// Cleared, not latched: once another tab frees quota the durable copy leads again.
		writesFailed = false
	} catch {
		// Private mode / storage disabled / quota: the ephemeral copy is the source of truth.
		writesFailed = true
	}
	claimTab(record.id)
}

// Duplicate-tab detection.
//
// "Duplicate tab" and `window.open` with an opener copy sessionStorage, so the
// new tab would resume the same session id and the same `chunkSeq`. Both tabs
// then upload chunk N under one key and overwrite each other, and the replay
// interleaves two DOMs. Each tab (not each SDK copy: the nonce lives on
// `globalThis`) leases the session it writes in localStorage; a tab that finds
// a live lease held by someone else starts its own session.
//
// A reload is not a duplicate: `pagehide` releases the lease before the next
// document reads it. A lease is live for `TAB_LEASE_TTL_MS` after its last
// write. A timer keeps it fresh whatever the visibility (hidden tabs run timers
// at least once a minute), so a hidden idle tab duplicated later still owns its
// session; a crashed tab's lease simply ages out.
const TAB_LEASE_PREFIX = "maple.session.tab."
const TAB_LEASE_TTL_MS = 2 * 60_000
const TAB_LEASE_REFRESH_MS = 5_000
const TAB_LEASE_KEEPALIVE_MS = 30_000
const TAB_NONCE_KEY = "__MAPLE_TAB_NONCE__"

/** The session id this tab has checked (or minted) and may keep using. */
let verifiedSessionId: string | undefined
let leaseWrittenAt = 0
let releaseInstalled = false
let leaseTimer: ReturnType<typeof setInterval> | undefined
/**
 * Set from `pagehide` until the page is shown again. The lifecycle's own
 * `pagehide` handler posts an `ended` row after ours runs, which writes the
 * record; re-leasing there would make the next load of this tab look like a
 * duplicate and rotate on every reload.
 */
let leaseReleased = false

function tabNonce(): string {
	const owner = globalThis as Record<string, unknown>
	const existing = owner[TAB_NONCE_KEY]
	if (typeof existing === "string") return existing
	const fresh = randomUuid()
	owner[TAB_NONCE_KEY] = fresh
	return fresh
}

function leaseStorage(): Storage | undefined {
	// Memory-only: one in-memory session per document, so there is no copied record to detect.
	if (!mayUseStorage()) return undefined
	try {
		return typeof window !== "undefined" ? window.localStorage : undefined
	} catch {
		return undefined
	}
}

function readLease(storage: Storage, sessionId: string): { nonce: string; at: number } | undefined {
	const raw = storage.getItem(`${TAB_LEASE_PREFIX}${sessionId}`)
	if (!raw) return undefined
	const split = raw.lastIndexOf(":")
	const at = Number(raw.slice(split + 1))
	return split > 0 && Number.isFinite(at) ? { nonce: raw.slice(0, split), at } : undefined
}

function claimTab(sessionId: string): void {
	const now = Date.now()
	if (verifiedSessionId === sessionId && now - leaseWrittenAt < TAB_LEASE_REFRESH_MS) return
	if (verifiedSessionId !== undefined && verifiedSessionId !== sessionId) releaseTab(verifiedSessionId)
	verifiedSessionId = sessionId
	if (leaseReleased) return
	leaseWrittenAt = now
	const storage = leaseStorage()
	if (!storage) return
	writeLease(storage, sessionId, now)
	installLeaseRelease()
	if (leaseTimer === undefined && typeof setInterval === "function") {
		leaseTimer = setInterval(refreshLease, TAB_LEASE_KEEPALIVE_MS)
	}
}

function writeLease(storage: Storage, sessionId: string, now: number): void {
	try {
		storage.setItem(`${TAB_LEASE_PREFIX}${sessionId}`, `${tabNonce()}:${now}`)
	} catch {
		// Storage full or blocked: detection degrades, capture does not.
	}
}

function refreshLease(): void {
	if (verifiedSessionId === undefined || leaseReleased) return
	// Nothing left to protect: the SDK withdrew, or the session went idle. Stops
	// the timer, so a shut-down or consent-revoked page stops writing storage.
	const record = readRecord()
	if (
		!hasConsent() ||
		record === undefined ||
		record.id !== verifiedSessionId ||
		isSessionExpired(record)
	) {
		clearInterval(leaseTimer)
		leaseTimer = undefined
		return
	}
	const storage = leaseStorage()
	if (!storage) return
	leaseWrittenAt = Date.now()
	writeLease(storage, verifiedSessionId, leaseWrittenAt)
}

function releaseTab(sessionId: string): void {
	const storage = leaseStorage()
	if (!storage) return
	try {
		if (readLease(storage, sessionId)?.nonce === tabNonce()) {
			storage.removeItem(`${TAB_LEASE_PREFIX}${sessionId}`)
		}
	} catch {
		// Best-effort.
	}
}

function installLeaseRelease(): void {
	if (releaseInstalled || typeof globalThis.addEventListener !== "function") return
	releaseInstalled = true
	globalThis.addEventListener("pagehide", () => {
		leaseReleased = true
		if (verifiedSessionId !== undefined) releaseTab(verifiedSessionId)
	})
	// A bfcache restore is the same tab coming back: lease again on next write.
	globalThis.addEventListener("pageshow", () => {
		leaseReleased = false
		leaseWrittenAt = 0
	})
}

/** Drop leases a crashed tab never released. */
function pruneLeases(storage: Storage, now: number): void {
	for (let i = storage.length - 1; i >= 0; i--) {
		const key = storage.key(i)
		if (!key?.startsWith(TAB_LEASE_PREFIX)) continue
		const lease = readLease(storage, key.slice(TAB_LEASE_PREFIX.length))
		if (!lease || now - lease.at > TAB_LEASE_TTL_MS) storage.removeItem(key)
	}
}

/**
 * Whether another live tab holds `record`'s session. Checked once per session
 * id per tab; after that this tab has claimed it.
 */
function ownedByAnotherTab(record: SessionRecord, now: number): boolean {
	if (verifiedSessionId === record.id) return false
	const storage = leaseStorage()
	if (!storage) return false
	try {
		pruneLeases(storage, now)
		const lease = readLease(storage, record.id)
		return lease !== undefined && lease.nonce !== tabNonce() && now - lease.at <= TAB_LEASE_TTL_MS
	} catch {
		return false
	}
}

/** Test seam: drop the in-memory record and its write-failure latch. */
export function resetSessionStorageStateForTests(): void {
	lastParsed = undefined
	ephemeral = undefined
	ephemeralStorage = undefined
	writesFailed = false
	recentCounters.clear()
}

/** Test seam: forget this tab's lease state. */
export function resetTabLeaseForTests(): void {
	verifiedSessionId = undefined
	leaseWrittenAt = 0
	leaseReleased = false
	if (leaseTimer !== undefined) clearInterval(leaseTimer)
	leaseTimer = undefined
}

export function isSessionExpired(record: SessionRecord, now = Date.now()): boolean {
	return now - record.lastActivityAt > IDLE_TIMEOUT_MS || now - record.startedAt > MAX_SESSION_MS
}

/** Observe genuine idle/lifetime rotation. Invoked before the new record is installed. */
export function onSessionRotate(listener: SessionRotationListener): () => void {
	rotationListeners.add(listener)
	return () => rotationListeners.delete(listener)
}

/**
 * Upgrade an in-flight session written by an older SDK. The visitor feature
 * can land while a tab still has the old record in sessionStorage; claiming
 * newness here makes that current session the new visitor's session and
 * consumes the one-shot claim so a later idle rotation cannot steal it.
 */
function migrateRecord(record: SessionRecord): SessionRecord {
	return record.visitorIsNew === undefined ? { ...record, visitorIsNew: claimNewVisitor() } : record
}

function installRotatedRecord(previous: SessionRecord | undefined, next: SessionRecord): void {
	if (previous) {
		for (const listener of rotationListeners) {
			try {
				listener(previous, next)
			} catch {
				// Rotation is storage-critical. A lifecycle observer must not keep an
				// expired id alive or prevent the other owners from rotating with it.
			}
		}
	}
	writeRecord(next)
}

/**
 * Resolve the active session, rotating to a fresh one if the previous session
 * has gone idle (or hit the lifetime cap). Touches `lastActivityAt` so calling
 * it on page load keeps a live session alive. The id is the correlation key
 * shared by OTel traces and replay events.
 */
export function getSession(): SessionRecord {
	const now = Date.now()
	const existing = readRecord()
	if (existing && !isSessionExpired(existing, now) && !ownedByAnotherTab(existing, now)) {
		const record = { ...migrateRecord(existing), lastActivityAt: now }
		writeRecord(record)
		return record
	}
	const record = freshRecord(now)
	installRotatedRecord(existing, record)
	return record
}

/** Force a new session boundary (used after a consent revoke/re-grant cycle). */
export function rotateSession(): SessionRecord | undefined {
	if (typeof window === "undefined") return undefined
	const previous = readRecord()
	const next = freshRecord(Date.now())
	installRotatedRecord(previous, next)
	return next
}

/**
 * Resolve the active session, rotating when the stored one has expired, and
 * persist the activity bump only once it has gone stale by
 * `ACTIVITY_TOUCH_THROTTLE_MS`. Shared by the two hot-path entry points so a
 * chatty page doesn't pay a sessionStorage read *and* write per span/event:
 * the write is throttled, and an unchanged record is not parsed again.
 */
function touchSession(now: number): SessionRecord {
	const existing = readRecord()
	if (existing && !isSessionExpired(existing, now) && !ownedByAnotherTab(existing, now)) {
		const migrated = migrateRecord(existing)
		const touched = { ...migrated, lastActivityAt: now }
		if (
			migrated !== existing ||
			verifiedSessionId !== existing.id ||
			now - existing.lastActivityAt > ACTIVITY_TOUCH_THROTTLE_MS
		) {
			writeRecord(touched)
		}
		return touched
	}
	const record = freshRecord(now)
	installRotatedRecord(existing, record)
	return record
}

/**
 * Resolve the active session id, minting/rotating as needed. Safe to call per
 * span: the activity touch is throttled. Returns `undefined` outside a browser
 * DOM (SSR, React Native), where browser sessions must not be minted.
 */
export function getSessionId(): string | undefined {
	if (typeof window === "undefined" || typeof document === "undefined") return undefined
	return touchSession(Date.now()).id
}

/**
 * Resolve the session a captured event belongs to. For `"input"` (what a person
 * does: clicks, typing, scrolling, navigation) this marks activity, rotating
 * first when the stored session has expired, and shares `getSessionId`'s
 * throttled touch; callers read the returned record's `id` to detect rotation.
 *
 * `"passive"` events (DOM mutations, console, network, errors) must neither keep
 * an abandoned page's session alive nor start a new one: they get the stored
 * record untouched, or `null` when it has expired. Undefined outside a browser.
 */
export function markActivity(kind: "input" | "passive" = "input"): SessionRecord | null | undefined {
	if (typeof window === "undefined") return undefined
	if (kind === "input") return touchSession(Date.now())
	const record = readRecord()
	return record !== undefined && !isSessionExpired(record) ? record : null
}

/**
 * Record a page view. Persisted on the session record rather than held in the
 * capture loop's memory so the count survives reloads within the session — a
 * two-page visit split by a refresh is not a bounce.
 */
export function noteNavigation(url: string): void {
	if (typeof window === "undefined") return
	const now = Date.now()
	const record = touchSession(now)
	writeRecord({
		...record,
		lastUrl: scrubUrl(url),
		pageViews: (record.pageViews ?? 0) + 1,
		lastActivityAt: now,
	})
}

/** Accumulate interaction/error counts onto the persisted session record. */
export function noteCounts(counts: { clickCount?: number; errorCount?: number }): void {
	const record = readRecord()
	if (!record) return
	writeRecord({
		...record,
		clickCount: counts.clickCount ?? record.clickCount ?? 0,
		errorCount: counts.errorCount ?? record.errorCount ?? 0,
	})
}

/**
 * Whether `sessionId` is the session charged for its visit. `claim` runs once,
 * on the first row, and the answer is persisted so heartbeats, reloads and the
 * `ended` row all agree with it.
 */
export function resolveBillable(sessionId: string, claim: () => boolean): boolean {
	const record = readRecord()
	if (!record || record.id !== sessionId) return false
	if (record.billable !== undefined) return record.billable
	const billable = claim()
	writeRecord({ ...record, billable })
	return billable
}

/**
 * The persisted session record as-is — no activity touch, no rotation. Use
 * this to read counters when posting a metadata row; `getSession()` would
 * rotate an idle session out from under the row being written.
 */
export function peekSession(): SessionRecord | undefined {
	return readRecord()
}

/**
 * Whether the current session belongs to a first-time visitor. Read off the
 * persisted record, so every metadata row of a session answers identically no
 * matter how many reloads or heartbeats it spans.
 */
export function isNewVisitorSession(): boolean {
	const record = readRecord()
	if (!record) return false
	const migrated = migrateRecord(record)
	if (migrated !== record) writeRecord(migrated)
	return migrated.visitorIsNew === true
}

/**
 * The acquisition context carried by a record. Takes the record rather than
 * re-reading storage, because every caller already holds one — the metadata
 * lifecycle posts from it.
 */
export function entryContextOf(record: SessionRecord): EntryContext {
	return {
		entryUrl: record.entryUrl ?? "",
		referrer: record.entryReferrer ?? "",
		utm: record.utm ?? {},
	}
}

/**
 * The counters of the last few sessions this document wrote, for a writer that
 * outlived its session's record (rotated, or replaced by another SDK copy):
 * taking the stored record's counter instead overwrote another session's blobs.
 */
interface SessionCounters {
	chunkSeq: number
	metaVersion: number | undefined
}
const recentCounters = new Map<string, SessionCounters>()
const MAX_RECENT_COUNTERS = 4

function rememberCounters(record: SessionRecord): void {
	recentCounters.delete(record.id)
	recentCounters.set(record.id, { chunkSeq: record.chunkSeq, metaVersion: record.metaVersion })
	for (const id of recentCounters.keys()) {
		if (recentCounters.size <= MAX_RECENT_COUNTERS) break
		recentCounters.delete(id)
	}
}

/**
 * Advance one counter of `sessionId`: on its persisted record when that is the
 * stored one, else on this document's memory of it. Undefined for a session
 * this document never wrote, whose counters it cannot know.
 */
function takeCounter(
	sessionId: string,
	take: (counters: SessionCounters) => { value: number; next: SessionCounters },
): number | undefined {
	const record = readRecord()
	if (record?.id === sessionId) {
		const { value, next } = take({ chunkSeq: record.chunkSeq, metaVersion: record.metaVersion })
		writeRecord({
			...record,
			chunkSeq: next.chunkSeq,
			...(next.metaVersion === undefined ? undefined : { metaVersion: next.metaVersion }),
		})
		return value
	}
	const remembered = recentCounters.get(sessionId)
	if (!remembered) return undefined
	const { value, next } = take(remembered)
	recentCounters.set(sessionId, next)
	return value
}

/**
 * Take the next replay chunk sequence number of `sessionId`. Monotonic across
 * reloads (persisted on the session record), so a refresh continues the
 * sequence instead of restarting at 0 and overwriting the previous load's blobs.
 * Undefined when the session's counter is unknown: the chunk must be dropped.
 */
export function nextChunkSeq(sessionId: string): number | undefined {
	return takeCounter(sessionId, (counters) => ({
		value: counters.chunkSeq,
		next: { ...counters, chunkSeq: counters.chunkSeq + 1 },
	}))
}

/**
 * Take the next session-metadata row version for the current session.
 * Monotonic per session across reloads, hide/resume cycles, and writers (both
 * SDKs share the persisted counter), so `argMax(field, Version)` on the
 * backend always resolves to the most recently posted row. Records written by
 * older SDKs (no `metaVersion`) already posted versions 1 and 2, so the
 * counter resumes at 3 for them; a fresh session starts at 1.
 */
export function nextMetaVersion(sessionId: string): number | undefined {
	return takeCounter(sessionId, (counters) => {
		const version = (counters.metaVersion ?? 2) + 1
		return { value: version, next: { ...counters, metaVersion: version } }
	})
}

/** A uniform draw in [0, 1) from Web Crypto, the same source session ids use. */
function uniformRandom(): number {
	const values = new Uint32Array(1)
	crypto.getRandomValues(values)
	return (values[0] ?? 0) / 0x1_0000_0000
}

/**
 * This session's replay sampling decision, rolled against `sampleRate` the
 * first time it is asked and then persisted, so every page load of the session
 * agrees. Call after `getSession()` has resolved the session.
 */
export function claimReplaySample(sampleRate: number): boolean {
	const record = readRecord() ?? getSession()
	if (record.replaySampled !== undefined) return record.replaySampled
	const sampled = uniformRandom() < sampleRate
	writeRecord({ ...record, replaySampled: sampled })
	return sampled
}

/** `record` uploads as it goes; `buffer` keeps the last minute in memory until an error. */
export type ReplayMode = "record" | "buffer" | "off"

/**
 * This session's replay mode: recorded at `sampleRate`, otherwise buffered for
 * errors at `onErrorSampleRate`. Rolled once per session and persisted, like
 * `claimReplaySample`.
 */
export function claimReplayMode(sampleRate: number, onErrorSampleRate: number): ReplayMode {
	if (claimReplaySample(sampleRate)) return "record"
	const record = readRecord() ?? getSession()
	if (record.replayBuffered === undefined) {
		const buffered = onErrorSampleRate > 0 && uniformRandom() < onErrorSampleRate
		writeRecord({ ...record, replayBuffered: buffered })
		return buffered ? "buffer" : "off"
	}
	return record.replayBuffered ? "buffer" : "off"
}

/** Recording of `sessionId` stopped for good: later recorder starts of it do nothing. */
export function markReplayHalted(sessionId: string): void {
	const record = readRecord()
	if (!record || record.id !== sessionId || record.replayHalted) return
	writeRecord({ ...record, replayHalted: true })
}

export function isReplayHalted(sessionId: string): boolean {
	const record = readRecord()
	return record?.id === sessionId && record.replayHalted === true
}

/** An error made this buffered session a recorded one: later loads record it from the start. */
export function markReplayTriggered(sessionId: string): void {
	const record = readRecord()
	if (!record || record.id !== sessionId) return
	writeRecord({ ...record, replaySampled: true, replayTrigger: "error" })
}

/**
 * Pin a session to the capture mode a running page is already in. A session
 * minted by idle rotation mid-page inherits that page's mode rather than
 * rolling again, and later loads of it honour the same answer.
 */
export function adoptReplayDecision(sessionId: string, recorded: boolean, buffered?: boolean): void {
	const record = readRecord()
	if (!record || record.id !== sessionId || record.replaySampled !== undefined) return
	writeRecord({
		...record,
		replaySampled: recorded,
		...(buffered !== undefined && !recorded ? { replayBuffered: buffered } : undefined),
	})
}
