import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { isReplayHalted, markReplayHalted, markReplayTriggered, nextChunkSeq } from "./replay-session-state"
import {
	adoptReplayDecision,
	claimReplayMode,
	claimReplaySample,
	getSession,
	getSessionId,
	isNewVisitorSession,
	markActivity,
	nextMetaVersion,
	onSessionRotate,
	peekSession,
	resetSessionStorageStateForTests,
	resetTabLeaseForTests,
	resolveBillable,
} from "./session"
import { resetVisitorCacheForTests } from "../identity/visitor"
import { configurePersistence, resetPersistenceForTests } from "../platform/persistence"

// Minimal in-memory sessionStorage standing in for the browser's, so the
// rotation logic can be exercised under Node with a controllable clock.
class FakeStorage {
	private store = new Map<string, string>()
	/** Reads keep working while writes throw: the quota-exhaustion shape. */
	writesThrow = false
	getItem(key: string): string | null {
		return this.store.has(key) ? this.store.get(key)! : null
	}
	setItem(key: string, value: string): void {
		if (this.writesThrow) throw new DOMException("quota", "QuotaExceededError")
		this.store.set(key, value)
	}
	removeItem(key: string): void {
		this.store.delete(key)
	}
	key(index: number): string | null {
		return [...this.store.keys()][index] ?? null
	}
	get length(): number {
		return this.store.size
	}
	clear(): void {
		this.store.clear()
	}
}

const MINUTE = 60_000
const STORAGE_KEY = "maple.session"

let storage: FakeStorage

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date("2026-05-22T12:00:00Z"))
	storage = new FakeStorage()
	resetVisitorCacheForTests()
	resetSessionStorageStateForTests()
	vi.stubGlobal("window", {
		sessionStorage: storage,
		localStorage: new FakeStorage(),
	})
	vi.stubGlobal("document", { cookie: "" })
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	resetPersistenceForTests()
})

describe("memory-only persistence", () => {
	it("keeps the session in memory and ignores a record from an earlier page", () => {
		const local = new FakeStorage()
		vi.stubGlobal("window", { sessionStorage: storage, localStorage: local })
		const earlier = getSession()
		// A new page load: the record from the earlier one is still in sessionStorage.
		resetSessionStorageStateForTests()
		resetTabLeaseForTests()
		local.clear()

		configurePersistence("memory")
		const current = getSession()
		vi.advanceTimersByTime(10 * MINUTE)
		markActivity()

		expect(current.id).not.toBe(earlier.id)
		expect(getSession().id).toBe(current.id)
		// Nothing new written: the earlier record is untouched and no tab lease exists.
		expect(storage.getItem(STORAGE_KEY)).toBe(JSON.stringify(earlier))
		expect(local.length).toBe(0)
	})
})

describe("getSession", () => {
	it("mints a fresh session on first call", () => {
		const s = getSession()
		expect(s.id).toMatch(/[0-9a-f-]{36}/)
		expect(s.chunkSeq).toBe(0)
		expect(s.startedAt).toBe(Date.now())
		expect(s.lastActivityAt).toBe(Date.now())
	})

	it("reuses the session across reloads within the idle window", () => {
		const first = getSession()
		vi.advanceTimersByTime(10 * MINUTE)
		const second = getSession()
		expect(second.id).toBe(first.id)
		// startedAt is stable so duration_ms reflects the whole session.
		expect(second.startedAt).toBe(first.startedAt)
		// lastActivityAt advances to keep the live session alive.
		expect(second.lastActivityAt).toBe(Date.now())
	})

	it("rotates to a new session after >30min idle", () => {
		const first = getSession()
		vi.advanceTimersByTime(31 * MINUTE)
		const second = getSession()
		expect(second.id).not.toBe(first.id)
		expect(second.chunkSeq).toBe(0)
		expect(second.startedAt).toBe(Date.now())
	})

	it("notifies rotation listeners before installing the replacement record", () => {
		const first = getSession()
		const rotations: Array<[string, string, string | undefined]> = []
		const stop = onSessionRotate((previous, next) => {
			rotations.push([previous.id, next.id, peekSession()?.id])
		})
		vi.advanceTimersByTime(31 * MINUTE)
		const second = getSession()
		stop()

		expect(rotations).toEqual([[first.id, second.id, first.id]])
	})

	it("rotates once the session passes the 24h lifetime cap", () => {
		const first = getSession()
		// Stay active every 10 min for just over 24h so idle never triggers — only the cap.
		for (let elapsed = 0; elapsed <= 25 * 60 * MINUTE; elapsed += 10 * MINUTE) {
			vi.advanceTimersByTime(10 * MINUTE)
			getSession()
		}
		const latest = getSession()
		expect(latest.id).not.toBe(first.id)
	})

	it("ignores a corrupt stored record and mints fresh", () => {
		storage.setItem(STORAGE_KEY, "{not json")
		const s = getSession()
		expect(s.id).toMatch(/[0-9a-f-]{36}/)
		storage.setItem(STORAGE_KEY, JSON.stringify({ id: "x", startedAt: Date.now() }))
		const rotated = getSession()
		expect(rotated.id).not.toBe("x")
	})
})

describe("getSessionId", () => {
	it("does not mint a browser session in React Native", () => {
		vi.stubGlobal("document", undefined)
		vi.stubGlobal("crypto", undefined)
		expect(getSessionId()).toBeUndefined()
		expect(storage.getItem(STORAGE_KEY)).toBeNull()
	})

	it("returns undefined outside a browser (SSR)", () => {
		delete (globalThis as { window?: unknown }).window
		expect(getSessionId()).toBeUndefined()
	})

	it("mints and persists a session standalone", () => {
		const id = getSessionId()
		expect(id).toMatch(/[0-9a-f-]{36}/)
		const stored = JSON.parse(storage.getItem(STORAGE_KEY)!)
		expect(stored.id).toBe(id)
		expect(stored.chunkSeq).toBe(0)
	})

	it("reuses a record written by getSession (browser SDK path) and preserves chunkSeq", () => {
		const s = getSession()
		nextChunkSeq(s.id)
		nextChunkSeq(s.id)
		vi.advanceTimersByTime(5 * MINUTE)
		expect(getSessionId()).toBe(s.id)
		const stored = JSON.parse(storage.getItem(STORAGE_KEY)!)
		expect(stored.chunkSeq).toBe(2)
	})

	it("is accepted back by getSession (effect SDK wrote first)", () => {
		const id = getSessionId()
		vi.advanceTimersByTime(5 * MINUTE)
		const s = getSession()
		expect(s.id).toBe(id)
		expect(nextChunkSeq(s.id)).toBe(0)
	})

	it("throttles the activity touch-write under 5s", () => {
		const id = getSessionId()
		const before = storage.getItem(STORAGE_KEY)
		vi.advanceTimersByTime(3_000)
		expect(getSessionId()).toBe(id)
		expect(storage.getItem(STORAGE_KEY)).toBe(before) // no write
		vi.advanceTimersByTime(3_000) // 6s since last persisted activity
		expect(getSessionId()).toBe(id)
		expect(storage.getItem(STORAGE_KEY)).not.toBe(before)
	})

	it("parses the stored record once for a burst of spans", () => {
		const id = getSessionId()
		const parses = vi.spyOn(JSON, "parse")
		for (let span = 0; span < 50; span++) expect(getSessionId()).toBe(id)

		expect(parses.mock.calls.length).toBeLessThanOrEqual(1)
		parses.mockRestore()
	})

	it("sees a record another SDK copy rewrote on the very next read", () => {
		getSessionId()
		getSessionId()
		const rewritten = { ...JSON.parse(storage.getItem(STORAGE_KEY)!), chunkSeq: 7 }
		storage.setItem(STORAGE_KEY, JSON.stringify(rewritten))

		expect(markActivity()?.chunkSeq).toBe(7)
	})

	it("hands each caller its own copy of the stored record", () => {
		getSession()
		const first = peekSession()
		if (first) first.chunkSeq = 99

		expect(peekSession()?.chunkSeq).toBe(0)
	})

	it("keeps a session alive through span activity that getSession would have rotated", () => {
		const id = getSessionId()
		for (let i = 0; i < 5; i++) {
			vi.advanceTimersByTime(20 * MINUTE)
			expect(getSessionId()).toBe(id)
		}
	})

	it("rotates after idle timeout", () => {
		const id = getSessionId()
		vi.advanceTimersByTime(31 * MINUTE)
		expect(getSessionId()).not.toBe(id)
	})

	it("falls back to an ephemeral session when storage throws (private mode)", () => {
		;(globalThis as { window?: unknown }).window = {
			sessionStorage: {
				getItem() {
					throw new Error("denied")
				},
				setItem() {
					throw new Error("denied")
				},
			},
		}
		const id = getSessionId()
		expect(id).toMatch(/[0-9a-f-]{36}/)
		expect(getSessionId()).toBe(id)
	})
})

describe("nextChunkSeq", () => {
	it("is monotonic and continues across a reload within the window", () => {
		const { id } = getSession()
		expect(nextChunkSeq(id)).toBe(0)
		expect(nextChunkSeq(id)).toBe(1)
		expect(nextChunkSeq(id)).toBe(2)

		// Reload within the window: seq must continue, not restart at 0.
		vi.advanceTimersByTime(5 * MINUTE)
		const reused = getSession()
		expect(reused.chunkSeq).toBe(3)
		expect(nextChunkSeq(id)).toBe(3)
		expect(nextChunkSeq(id)).toBe(4)
	})

	it("restarts at 0 for a rotated session", () => {
		const first = getSession()
		nextChunkSeq(first.id)
		nextChunkSeq(first.id)
		vi.advanceTimersByTime(31 * MINUTE)
		const rotated = getSession()
		expect(nextChunkSeq(rotated.id)).toBe(0)
	})

	it("never hands a rotated-out session the new session's counter", () => {
		const first = getSession()
		nextChunkSeq(first.id)
		vi.advanceTimersByTime(31 * MINUTE)
		const rotated = getSession()
		// A recorder of the old session flushing late continues its own sequence.
		expect(nextChunkSeq(first.id)).toBe(1)
		expect(nextChunkSeq(rotated.id)).toBe(0)
		expect(nextChunkSeq("never-seen")).toBeUndefined()
	})
})

describe("a host app clearing sessionStorage (logout)", () => {
	it("keeps the session and its counters from memory instead of minting a new one", () => {
		const rotations = vi.fn()
		onSessionRotate(rotations)
		const { id } = getSession()
		expect(nextChunkSeq(id)).toBe(0)
		expect(nextMetaVersion(id)).toBe(1)

		storage.clear()
		expect(markActivity()?.id).toBe(id)
		expect(nextChunkSeq(id)).toBe(1)
		expect(nextMetaVersion(id)).toBe(2)
		expect(rotations).not.toHaveBeenCalled()
		// Written back, so the next load of the tab resumes it too.
		expect(JSON.parse(storage.getItem(STORAGE_KEY)!).id).toBe(id)
	})

	it("does not adopt the memory of another document's storage", () => {
		const { id } = getSession()
		vi.stubGlobal("window", { sessionStorage: new FakeStorage(), localStorage: new FakeStorage() })
		expect(getSession().id).not.toBe(id)
	})
})

describe("nextMetaVersion", () => {
	it("starts at 1 for a fresh session and increments monotonically", () => {
		const { id } = getSession()
		expect(nextMetaVersion(id)).toBe(1)
		expect(nextMetaVersion(id)).toBe(2)
		expect(nextMetaVersion(id)).toBe(3)
	})

	it("resumes at 3 for a legacy record without the counter (v1 active + v2 ended already posted)", () => {
		storage.setItem(
			STORAGE_KEY,
			JSON.stringify({ id: "legacy", startedAt: Date.now(), lastActivityAt: Date.now(), chunkSeq: 5 }),
		)
		expect(nextMetaVersion("legacy")).toBe(3)
		expect(nextMetaVersion("legacy")).toBe(4)
	})

	it("survives a reload within the window and restarts for a rotated session", () => {
		const { id } = getSession()
		nextMetaVersion(id) // 1
		nextMetaVersion(id) // 2
		vi.advanceTimersByTime(5 * MINUTE)
		getSession() // reload within window keeps the counter
		expect(nextMetaVersion(id)).toBe(3)
		vi.advanceTimersByTime(31 * MINUTE)
		const rotated = getSession() // rotation resets it
		expect(nextMetaVersion(rotated.id)).toBe(1)
	})
})

describe("markActivity", () => {
	it("leaves the session untouched for passive events, and reports an idle one as gone", () => {
		const first = getSession()
		vi.advanceTimersByTime(20 * MINUTE)
		// A DOM mutation or a polling request: not activity.
		expect(markActivity("passive")?.id).toBe(first.id)
		vi.advanceTimersByTime(11 * MINUTE)
		expect(markActivity("passive")).toBeNull()
		// Neither rotated: the next real input does.
		expect(peekSession()?.id).toBe(first.id)
		expect(markActivity("input")?.id).not.toBe(first.id)
	})

	it("pushes back the idle deadline so a session is not rotated", () => {
		const first = getSession()
		vi.advanceTimersByTime(20 * MINUTE)
		markActivity()
		vi.advanceTimersByTime(20 * MINUTE) // 40min since start, but only 20min since activity
		const second = getSession()
		expect(second.id).toBe(first.id)
	})
})

describe("new-visitor attribution", () => {
	it("survives a reload, because the winning metadata row is the last one written", () => {
		const first = getSession()
		expect(first.visitorIsNew).toBe(true)
		expect(isNewVisitorSession()).toBe(true)

		// A reload clears the in-memory "minted just now" flag but keeps the
		// session. Re-deriving it here would post `visitor_is_new = 0` at a higher
		// Version, and ReplacingMergeTree would keep *that* row — turning every
		// new visitor who refreshes into a returning one.
		resetVisitorCacheForTests()
		expect(getSession().id).toBe(first.id)
		expect(isNewVisitorSession()).toBe(true)
	})

	it("does not mark the session a visitor rotates into as new", () => {
		expect(getSession().visitorIsNew).toBe(true)
		vi.advanceTimersByTime(31 * MINUTE)
		// Same visitor, new session: the id was not minted for it.
		expect(getSession().visitorIsNew).toBe(false)
		expect(isNewVisitorSession()).toBe(false)
	})

	it("migrates a legacy in-flight session and consumes the new-visitor claim", () => {
		storage.setItem(
			STORAGE_KEY,
			JSON.stringify({ id: "old", startedAt: Date.now(), lastActivityAt: Date.now(), chunkSeq: 0 }),
		)
		expect(isNewVisitorSession()).toBe(true)
		expect(JSON.parse(storage.getItem(STORAGE_KEY)!).visitorIsNew).toBe(true)

		vi.advanceTimersByTime(31 * MINUTE)
		expect(getSession().visitorIsNew).toBe(false)
	})
})

// The record validator was an `effect/Schema` decoder until it became the
// single largest item in the browser SDK's page-load budget. These pin the
// semantics that replaced it, since records written by the old decoder are
// still out there in real sessionStorage.
//
// Every fixture carries its own id, deliberately: a rejected record falls back
// to the module's in-memory `ephemeral` copy, which outlives a test, so a
// shared id would let a previous test's session masquerade as this one's.
describe("stored record validation", () => {
	const base = (id: string) => ({
		id,
		startedAt: Date.now(),
		lastActivityAt: Date.now(),
		chunkSeq: 3,
	})
	const store = (record: unknown): void => storage.setItem(STORAGE_KEY, JSON.stringify(record))

	it("accepts a minimal record written by an older SDK", () => {
		store(base("sess-minimal"))
		expect(getSession().id).toBe("sess-minimal")
	})

	it("accepts a record carrying every optional field", () => {
		store({
			...base("sess-full"),
			metaVersion: 4,
			entryUrl: "https://acme.test/pricing",
			entryReferrer: "https://news.test",
			utm: { utm_source: "hn" },
			visitorIsNew: true,
			lastUrl: "https://acme.test/checkout",
			pageViews: 2,
			clickCount: 7,
			errorCount: 1,
		})
		const session = getSession()
		expect(session.id).toBe("sess-full")
		expect(session.metaVersion).toBe(4)
		expect(session.utm).toEqual({ utm_source: "hn" })
		expect(session.visitorIsNew).toBe(true)
	})

	it.each([
		["a required field of the wrong type", { ...base("sess-bad"), chunkSeq: "3" }],
		["an optional number of the wrong type", { ...base("sess-bad"), pageViews: "2" }],
		["an optional string of the wrong type", { ...base("sess-bad"), entryUrl: 404 }],
		["an optional boolean of the wrong type", { ...base("sess-bad"), visitorIsNew: "yes" }],
		["a utm map with a non-string value", { ...base("sess-bad"), utm: { utm_source: 5 } }],
		// `null` is not an accepted stand-in for absent — `Schema.optionalKey`
		// rejected it too, and a null here means something wrote a shape we do
		// not understand.
		["a null in place of an absent optional", { ...base("sess-bad"), metaVersion: null }],
		["a JSON array rather than an object", [base("sess-bad")]],
		["a JSON scalar rather than an object", "sess-bad"],
	])("rejects %s rather than adopting it", (_label, record) => {
		store(record)
		expect(getSession().id).not.toBe("sess-bad")
	})

	it("drops an unknown key written by a newer SDK rather than carrying it", () => {
		store({ ...base("sess-future"), somethingFromTheFuture: "keep-out" })
		const session = getSession()
		expect(session.id).toBe("sess-future")
		expect(session).not.toHaveProperty("somethingFromTheFuture")
	})
})

describe("duplicated tabs", () => {
	const TAB_NONCE_KEY = "__MAPLE_TAB_NONCE__"
	const owner = globalThis as Record<string, unknown>

	afterEach(() => {
		resetTabLeaseForTests()
		delete owner[TAB_NONCE_KEY]
	})

	/** Another tab with a copy of this tab's sessionStorage and its own nonce. */
	const becomeDuplicateTab = (): void => {
		resetTabLeaseForTests()
		owner[TAB_NONCE_KEY] = "other-tab"
	}

	it("starts its own session instead of sharing the copied one", () => {
		const original = getSession()
		nextChunkSeq(original.id)
		becomeDuplicateTab()
		const duplicate = getSession()
		expect(duplicate.id).not.toBe(original.id)
		expect(nextChunkSeq(duplicate.id)).toBe(0)
	})

	it("keeps the session when the other tab's lease has aged out", () => {
		const original = getSession()
		// The tab crashed: nothing refreshes its lease any more.
		resetTabLeaseForTests()
		vi.advanceTimersByTime(3 * MINUTE)
		becomeDuplicateTab()
		expect(getSession().id).toBe(original.id)
	})

	it("starts its own session when the original tab sat hidden and idle past the lease lifetime", () => {
		resetTabLeaseForTests()
		const original = getSession()
		// No session writes at all for ten minutes, as in a background tab.
		vi.advanceTimersByTime(10 * MINUTE)
		becomeDuplicateTab()
		expect(getSession().id).not.toBe(original.id)
	})

	it("keeps the session for another SDK copy in the same tab", () => {
		const original = getSession()
		resetTabLeaseForTests()
		expect(getSession().id).toBe(original.id)
	})
})

describe("replay sampling", () => {
	it("rolls once per session and keeps the answer", () => {
		getSession()
		expect(claimReplaySample(1)).toBe(true)
		expect(claimReplaySample(0)).toBe(true)
	})

	it("lets a running page pin a rotated session to its mode", () => {
		const session = getSession()
		adoptReplayDecision(session.id, false)
		expect(claimReplaySample(1)).toBe(false)
		adoptReplayDecision(session.id, true)
		expect(claimReplaySample(1)).toBe(false)
	})
})

describe("claimReplayMode", () => {
	it("records at the sample rate, else buffers for errors, and keeps the answer", () => {
		getSession()
		expect(claimReplayMode(0, 1)).toBe("buffer")
		expect(claimReplayMode(1, 0)).toBe("buffer")
	})

	it("is off when neither rate claims the session", () => {
		getSession()
		expect(claimReplayMode(0, 0)).toBe("off")
		expect(claimReplayMode(0, 1)).toBe("off")
	})

	it("records later loads of a session an error triggered", () => {
		const session = getSession()
		expect(claimReplayMode(0, 1)).toBe("buffer")
		markReplayTriggered(session.id)
		expect(claimReplayMode(0, 1)).toBe("record")
		expect(peekSession()?.replayTrigger).toBe("error")
	})

	it("keeps a record whose trigger a newer SDK wrote, instead of starting a new session", () => {
		const now = Date.now()
		storage.setItem(
			STORAGE_KEY,
			JSON.stringify({
				id: "newer",
				startedAt: now,
				lastActivityAt: now,
				chunkSeq: 0,
				replayTrigger: "manual",
			}),
		)
		expect(getSession().id).toBe("newer")
		expect(peekSession()?.replayTrigger).toBeUndefined()
	})

	it("pins a rotated session to buffering when the page buffers", () => {
		const session = getSession()
		adoptReplayDecision(session.id, false, true)
		expect(claimReplayMode(0, 0)).toBe("buffer")
	})
})

describe("quota exhaustion", () => {
	it("keeps nextMetaVersion advancing when reads work but writes throw", () => {
		// Pinned at 1, every heartbeat was billed as a new session.
		const { id } = getSession()
		storage.writesThrow = true
		expect([nextMetaVersion(id), nextMetaVersion(id), nextMetaVersion(id)]).toEqual([1, 2, 3])
	})

	it("hands control back to storage once writes recover", () => {
		const { id } = getSession()
		storage.writesThrow = true
		nextMetaVersion(id)
		nextMetaVersion(id)
		storage.writesThrow = false

		expect(nextMetaVersion(id)).toBe(3)
		expect(JSON.parse(storage.getItem(STORAGE_KEY)!).metaVersion).toBe(3)
	})
})

describe("replay halt", () => {
	it("is remembered across a reload, for that session only", () => {
		const first = getSession()
		markReplayHalted(first.id)
		resetSessionStorageStateForTests()
		expect(isReplayHalted(first.id)).toBe(true)
		vi.advanceTimersByTime(31 * MINUTE)
		const next = getSession()
		expect(isReplayHalted(next.id)).toBe(false)
		expect(isReplayHalted(first.id)).toBe(false)
	})
})

describe("resolveBillable", () => {
	it("claims once and reads the persisted verdict back after a reload", () => {
		const { id } = getSession()
		const claim = vi.fn(() => true)

		expect(resolveBillable(id, claim)).toBe(true)
		resetSessionStorageStateForTests()
		expect(resolveBillable(id, claim)).toBe(true)
		expect(claim).toHaveBeenCalledTimes(1)
		expect(JSON.parse(storage.getItem(STORAGE_KEY)!).billable).toBe(true)
	})

	it("never claims for a session that is not the stored one", () => {
		getSession()
		const claim = vi.fn(() => true)
		expect(resolveBillable("someone-else", claim)).toBe(false)
		expect(claim).not.toHaveBeenCalled()
	})
})
