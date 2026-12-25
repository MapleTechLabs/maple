import * as DateTime from "effect/DateTime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	getSession,
	markActivity,
	noteNavigation,
	peekSession,
	resetSessionStorageStateForTests,
	resetTabLeaseForTests,
	rotateSession,
} from "./session"
import { type SessionLifecycleHooks, type SessionSuspendOptions, startSessionLifecycle } from "./lifecycle"
import { resetVisitClaimForTests } from "../identity/visit"
import { resetVisitorCacheForTests, setVisitorTracking } from "../identity/visitor"
import {
	configurePrivacy,
	mayPersistIdentifier,
	type PrivacyOptions,
	resetConsentForTests,
} from "../identity/consent"
import { COOKIELESS_VISITOR_ID } from "../identity/row-visitor"
import * as Arr from "effect/Array"

// Same in-memory storage stand-in session.test.ts uses, so the rotation logic
// under test is the real one on a controllable clock.
class FakeStorage {
	private store = new Map<string, string>()
	getItem(key: string): string | null {
		return this.store.has(key) ? this.store.get(key)! : null
	}
	setItem(key: string, value: string): void {
		this.store.set(key, value)
	}
	removeItem(key: string): void {
		this.store.delete(key)
	}
	get size(): number {
		return this.store.size
	}
}

type Listener = () => void

class Listeners {
	private readonly byType = new Map<string, Set<Listener>>()
	readonly add = (type: string, fn: Listener): void => {
		let set = this.byType.get(type)
		if (!set) {
			set = new Set()
			this.byType.set(type, set)
		}
		set.add(fn)
	}
	readonly remove = (type: string, fn: Listener): void => {
		this.byType.get(type)?.delete(fn)
	}
	readonly dispatch = (type: string): void => {
		// Set iteration tolerates a handler removing itself mid-dispatch.
		for (const fn of this.byType.get(type) ?? []) fn()
	}
}

const MINUTE = 60_000
const HEARTBEAT = 60_000

interface PostedRow {
	readonly row: Record<string, unknown>
	readonly keepalive: boolean
}

let posted: PostedRow[]
let documentListeners: Listeners
let windowListeners: Listeners
interface MutableDocumentStub {
	visibilityState: string
	addEventListener: Listeners["add"]
	removeEventListener: Listeners["remove"]
}
let doc: MutableDocumentStub
/** The visitor's localStorage, shared by every tab a test opens. */
let localStorage: FakeStorage

const statuses = (): string[] => posted.map((p) => String(p.row.status))
const last = (): Record<string, unknown> => Arr.getUnsafe(posted, posted.length - 1).row

const start = (hooks: Partial<SessionLifecycleHooks> = {}) =>
	startSessionLifecycle(
		{ serviceName: "web", getTraceIds: () => ["trace-1"] },
		{
			recorded: false,
			post: (row, keepalive) => {
				posted.push({ row, keepalive })
			},
			...hooks,
		},
	)

/** Let the rotation listener's re-arm microtask run. */
const flushMicrotasks = (): Promise<void> => Promise.resolve()

const setVisibility = (state: "visible" | "hidden"): void => {
	doc.visibilityState = state
	documentListeners.dispatch("visibilitychange")
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(DateTime.toDateUtc(DateTime.makeUnsafe("2026-05-22T12:00:00Z")))
	posted = []
	documentListeners = new Listeners()
	windowListeners = new Listeners()
	resetVisitorCacheForTests()
	resetVisitClaimForTests()
	doc = {
		visibilityState: "visible",
		addEventListener: documentListeners.add,
		removeEventListener: documentListeners.remove,
	}
	const globals = globalThis as Record<string, unknown>
	localStorage = new FakeStorage()
	globals.window = { sessionStorage: new FakeStorage(), localStorage }
	globals.document = doc
	globals.addEventListener = windowListeners.add
	globals.removeEventListener = windowListeners.remove
})

afterEach(() => {
	vi.useRealTimers()
	const globals = globalThis as Record<string, unknown>
	delete globals.window
	delete globals.document
	delete globals.addEventListener
	delete globals.removeEventListener
})

describe("startSessionLifecycle", () => {
	it("skips the pause hook when the hidden POST shuts down capture", async () => {
		const onPause = vi.fn()
		const onSuspend = vi.fn()
		const handle = start({
			onPause,
			onSuspend,
			post: (row, keepalive) => {
				posted.push({ row, keepalive })
				if (row.status === "ended") void handle.shutdown()
			},
		})!
		setVisibility("hidden")
		await handle.shutdown()
		expect(onSuspend).toHaveBeenCalledTimes(1)
		expect(onPause).not.toHaveBeenCalled()
		expect(statuses()).toEqual(["active", "ended"])
	})

	it("settles when the suspend hook directly returns shutdown", async () => {
		const handle = start({ onSuspend: (): Promise<void> => handle.shutdown() })!
		const pending = handle.shutdown()
		expect(handle.shutdown()).toBe(pending)
		await pending
		expect(statuses()).toEqual(["active", "ended"])
	})

	it("settles when an async suspend hook returns shutdown", async () => {
		const handle = start({ onSuspend: async (): Promise<void> => handle.shutdown() })!
		const settled = vi.fn()
		const pending = handle.shutdown()
		void pending.then(settled)
		await vi.advanceTimersByTimeAsync(0)
		expect(settled).toHaveBeenCalledTimes(1)
		expect(handle.shutdown()).toBe(pending)
		expect(statuses()).toEqual(["active", "ended"])
	})

	it("does not restart heartbeats when the resume POST shuts down the session", async () => {
		let shutdown: Promise<void> | undefined
		const handle = start({
			onPause: () => {},
			post: (row, keepalive) => {
				posted.push({ row, keepalive })
				if (posted.length === 3) shutdown = handle!.shutdown()
			},
		})
		setVisibility("hidden")
		setVisibility("visible")
		await shutdown
		const count = posted.length
		vi.advanceTimersByTime(HEARTBEAT)
		expect(posted).toHaveLength(count)
		expect(last().status).toBe("ended")
	})

	it("waits for independent work after a reentrant shutdown and propagates its outcome", async () => {
		let reject = (_error: Error) => {}
		const work = new Promise<void>((_, fail) => (reject = fail))
		const reentered = vi.fn()
		const failure = new Error("suspend failed")
		const handle = start({
			onSuspend: async () => {
				await handle.shutdown()
				reentered()
				await work
			},
		})!
		const first = handle.shutdown()
		const second = handle.shutdown()
		expect(second).toBe(first)
		const settled = vi.fn()
		void first.then(settled, settled)
		await vi.advanceTimersByTimeAsync(0)
		expect(reentered).toHaveBeenCalledTimes(1)
		expect(settled).not.toHaveBeenCalled()
		reject(failure)
		await expect(first).rejects.toBe(failure)
		expect(settled).toHaveBeenCalledWith(failure)
		expect(statuses()).toEqual(["active", "ended"])
	})

	it("posts an active row on start and heartbeats while the tab is visible", () => {
		const handle = start()
		expect(handle).toBeDefined()
		expect(statuses()).toEqual(["active"])
		expect(last().version).toBe(1)
		expect(last().session_id).toBe(handle!.sessionId)

		vi.advanceTimersByTime(2 * HEARTBEAT)
		expect(statuses()).toEqual(["active", "active", "active"])
		expect(last().version).toBe(3)
	})

	it("skips the heartbeat while the tab is hidden", () => {
		start()
		// Not a visibilitychange — a tab that was already hidden, or one whose
		// hide handler already ran.
		doc.visibilityState = "hidden"
		vi.advanceTimersByTime(5 * HEARTBEAT)
		expect(statuses()).toEqual(["active"])
	})
})

describe("billable_start", () => {
	/** A second tab: its own sessionStorage, the visitor's shared localStorage. */
	const openSecondTab = (): void => {
		const globals = globalThis as Record<string, unknown>
		globals.window = { sessionStorage: new FakeStorage(), localStorage }
		resetVisitClaimForTests()
	}

	it("is sticky across the session's rows, while only version 1 is billed", () => {
		start()
		expect(last()).toMatchObject({ version: 1, billable_start: 1 })

		vi.advanceTimersByTime(HEARTBEAT)
		expect(last()).toMatchObject({ version: 2, billable_start: 1 })

		windowListeners.dispatch("pagehide")
		expect(last()).toMatchObject({ status: "ended", billable_start: 1 })
	})

	it("does not bill a second tab inside the same visit", () => {
		start()
		expect(last().billable_start).toBe(1)

		openSecondTab()
		start()
		expect(last()).toMatchObject({ version: 1, billable_start: 0 })
	})

	it("measures the visit from the latest activity, not from the claim", () => {
		start()
		// 45 active minutes: heartbeats carry the activity into the visit marker.
		for (let i = 0; i < 45; i++) {
			vi.advanceTimersByTime(MINUTE)
			markActivity()
		}

		openSecondTab()
		start()
		expect(last()).toMatchObject({ version: 1, billable_start: 0 })
	})

	it("bills the session an idle rotation starts", async () => {
		start()
		vi.advanceTimersByTime(31 * MINUTE)
		posted = []
		rotateSession()
		await flushMicrotasks()

		expect(last()).toMatchObject({ status: "active", billable_start: 1 })
	})

	it("keeps the claim off storage when visitor tracking is off", () => {
		setVisitorTracking(false)
		start()
		expect(last().billable_start).toBe(1)

		expect(localStorage.getItem("maple.visit")).toBeNull()
	})
})

describe("cookieless persistence", () => {
	/** What the SDK init does: configure privacy, then gate the stored visitor id on it. */
	const configure = (privacy: PrivacyOptions): void => {
		configurePrivacy(privacy)
		setVisitorTracking(mayPersistIdentifier())
	}

	/** A fresh document: its own sessionStorage and no in-memory session or visit claim. */
	let tabStorage: FakeStorage
	const loadPage = (): void => {
		resetSessionStorageStateForTests()
		resetTabLeaseForTests()
		resetVisitClaimForTests()
		tabStorage = new FakeStorage()
		const globals = globalThis as Record<string, unknown>
		globals.window = { sessionStorage: tabStorage, localStorage }
	}

	beforeEach(loadPage)

	afterEach(() => {
		resetConsentForTests()
		resetSessionStorageStateForTests()
		resetTabLeaseForTests()
		vi.unstubAllGlobals()
	})

	it("asks the gateway for a visitor id and stores nothing on the device", () => {
		configure({ persistence: "cookieless" })
		start()

		expect(last()).toMatchObject({
			visitor_id: COOKIELESS_VISITOR_ID,
			visitor_is_new: 0,
			version: 1,
			billable_start: 1,
		})
		const attrs = last().resource_attributes as Record<string, string>
		expect(attrs["maple.visitor.mode"]).toBe("cookieless")
		expect(attrs["maple.visitor.persisted"]).toBeUndefined()
		expect(localStorage.size).toBe(0)
		expect(tabStorage.size).toBe(0)
	})

	it("bills every page load's first session row, like memory-only mode", () => {
		configure({ persistence: "cookieless" })
		start()
		expect(last()).toMatchObject({ version: 1, billable_start: 1 })

		// A second page load within the visit: the gateway, not the device, dedupes it.
		loadPage()
		start()
		expect(last()).toMatchObject({ version: 1, billable_start: 1 })
	})

	it.each([
		["Global Privacy Control", { persistence: "cookieless" }, { globalPrivacyControl: true }],
		["denied consent", { persistence: "cookieless", requireConsent: true }, {}],
		["persistVisitorId: false", { persistence: "cookieless", persistVisitorId: false }, {}],
	] as const)("sends an empty visitor id under %s", (_, privacy, nav) => {
		vi.stubGlobal("navigator", nav)
		configure(privacy)
		start()

		expect(last().visitor_id).toBe("")
		const attrs = last().resource_attributes as Record<string, string>
		expect(attrs["maple.visitor.mode"]).toBeUndefined()
	})

	it("keeps memory-only rows free of any visitor id", () => {
		configure({ persistence: "memory" })
		start()
		expect(last()).toMatchObject({ visitor_id: "", visitor_is_new: 0, billable_start: 1 })
		const attrs = last().resource_attributes as Record<string, string>
		expect(attrs["maple.visitor.mode"]).toBeUndefined()
	})
})

describe("idle expiry", () => {
	it("ends the session from the heartbeat instead of keeping an abandoned tab active", () => {
		start()
		vi.advanceTimersByTime(31 * MINUTE)

		// One `ended`, at the first heartbeat past the 30-minute idle window, and
		// nothing after it: heartbeating on would stretch an abandoned tab into an
		// hours-long session measured in wall-clock rather than active time.
		expect(statuses().filter((s) => s === "ended")).toHaveLength(1)
		expect(statuses()[statuses().length - 1]).toBe("ended")
		expect(last().end_time).toBeDefined()

		const afterEnd = posted.length
		vi.advanceTimersByTime(10 * MINUTE)
		expect(posted).toHaveLength(afterEnd)
	})

	it("keeps heartbeating a session that activity is keeping alive", () => {
		start()
		// 40 minutes of use in 5-minute steps: past the idle window in total, never
		// idle for it. Expiry is judged on the persisted record, so the activity
		// bumps have to be visible to the heartbeat.
		for (let i = 0; i < 8; i++) {
			vi.advanceTimersByTime(5 * MINUTE)
			markActivity()
		}
		expect(statuses()).not.toContain("ended")
		expect(posted).toHaveLength(1 + 40)
	})

	it("wakes back up when a rotation replaces the expired session", async () => {
		const onSessionChange = vi.fn()
		const handle = start({ onSessionChange })
		const first = handle!.sessionId

		vi.advanceTimersByTime(31 * MINUTE)
		expect(statuses()[statuses().length - 1]).toBe("ended")

		// Real activity resolves the session, which rotates it — and the dormant
		// lifecycle re-arms under the new id.
		markActivity()
		await flushMicrotasks()

		expect(onSessionChange).toHaveBeenCalledTimes(1)
		expect(handle!.sessionId).not.toBe(first)
		expect(last().status).toBe("active")
		expect(last().session_id).toBe(handle!.sessionId)
		expect(last().version).toBe(1)
	})
})

describe("idle rotation", () => {
	it("ends the outgoing session and starts the incoming one", async () => {
		const onSessionChange = vi.fn()
		const onStart = vi.fn()
		const handle = start({ onSessionChange, onStart })
		const first = handle!.sessionId
		posted = []

		rotateSession()
		// The `ended` row is posted synchronously, under the outgoing id.
		expect(statuses()).toEqual(["ended"])
		expect(last().session_id).toBe(first)
		expect(last().trace_ids).toEqual(["trace-1"])

		await flushMicrotasks()
		expect(statuses()).toEqual(["ended", "active"])
		expect(last().session_id).toBe(handle!.sessionId)
		expect(handle!.sessionId).not.toBe(first)
		expect(onSessionChange).toHaveBeenCalledWith(handle!.sessionId)
		// Capture restarts under the new record, not the replaced one.
		expect(onStart).toHaveBeenLastCalledWith(expect.objectContaining({ id: handle!.sessionId }))
	})
})

describe("visibility", () => {
	it("ends on hide with keepalive and resumes with a fresh active row", () => {
		const suspends: SessionSuspendOptions[] = []
		const onStart = vi.fn()
		start({ onStart, onSuspend: (options) => void suspends.push(options) })
		expect(onStart).toHaveBeenCalledTimes(1)

		setVisibility("hidden")
		expect(statuses()).toEqual(["active", "ended"])
		expect(Arr.getUnsafe(posted, 1).keepalive).toBe(true)
		expect(suspends).toEqual([{ flush: true, keepalive: true }])

		// A second hide signal (pagehide after visibilitychange) must not post again.
		windowListeners.dispatch("pagehide")
		expect(statuses()).toEqual(["active", "ended"])

		setVisibility("visible")
		expect(statuses()).toEqual(["active", "ended", "active"])
		expect(onStart).toHaveBeenCalledTimes(2)
	})

	it("does not resume an expired session — it rotates instead", async () => {
		const handle = start()
		const first = handle!.sessionId
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		posted = []

		setVisibility("visible")
		await flushMicrotasks()

		expect(statuses()).toEqual(["active"])
		expect(handle!.sessionId).not.toBe(first)
		expect(last().session_id).toBe(handle!.sessionId)
	})

	it("takes over the session a later page stored while this one was in the back/forward cache", () => {
		const onSessionChange = vi.fn()
		const handle = start({ onSessionChange })
		const first = handle!.sessionId
		setVisibility("hidden")
		windowListeners.dispatch("pagehide")
		const storage = window.sessionStorage
		storage.setItem(
			"maple.session",
			(storage.getItem("maple.session") ?? "").replaceAll(first, "later-page"),
		)
		posted = []

		setVisibility("visible")
		expect(statuses()).toEqual(["active"])
		expect(last().session_id).toBe("later-page")
		expect(handle!.sessionId).toBe("later-page")
		expect(onSessionChange).toHaveBeenCalledExactlyOnceWith("later-page")
	})

	it("posts an ended row with observed trace ids on pagehide", () => {
		start()
		windowListeners.dispatch("pagehide")
		expect(statuses()).toEqual(["active", "ended"])
		expect(last().trace_ids).toEqual(["trace-1"])
		expect(last().duration_ms).toBe(0)
	})
})

describe("visibility with an owner that pauses", () => {
	const pausing = () => {
		const calls: string[] = []
		const hooks: Partial<SessionLifecycleHooks> = {
			onStart: () => void calls.push("start"),
			onSuspend: (options) => void calls.push(`suspend:${options.keepalive}`),
			onPause: (options) => void calls.push(`pause:${options.keepalive}`),
		}
		return { calls, hooks }
	}

	it("flushes on hide and resumes the same capture on show", () => {
		const { calls, hooks } = pausing()
		const handle = start(hooks)
		const id = handle!.sessionId
		setVisibility("hidden")
		expect(statuses()).toEqual(["active", "ended"])
		expect(Arr.getUnsafe(posted, 1).keepalive).toBe(true)
		setVisibility("visible")
		expect(statuses()).toEqual(["active", "ended", "active"])
		expect(calls).toEqual(["start", "pause:true"])
		expect(handle!.sessionId).toBe(id)
		// The heartbeat runs again.
		vi.advanceTimersByTime(HEARTBEAT)
		expect(statuses()).toEqual(["active", "ended", "active", "active"])
	})

	it("keeps a hidden session ended when something announces it, such as an error trigger", () => {
		const { hooks } = pausing()
		const handle = start(hooks)
		setVisibility("hidden")
		handle!.announce()
		expect(statuses()).toEqual(["active", "ended", "ended"])
		setVisibility("visible")
		expect(statuses().at(-1)).toBe("active")
	})

	it("stops capture without a second ended row when the hidden page unloads", () => {
		const { calls, hooks } = pausing()
		start(hooks)
		setVisibility("hidden")
		windowListeners.dispatch("pagehide")
		expect(statuses()).toEqual(["active", "ended"])
		expect(calls).toEqual(["start", "pause:true", "suspend:true"])
		// A back/forward cache restore starts capture again.
		setVisibility("visible")
		expect(calls).toEqual(["start", "pause:true", "suspend:true", "start"])
	})

	it("stops capture once a hidden tab passes the idle timeout, and rotates when shown", async () => {
		const { calls, hooks } = pausing()
		const handle = start(hooks)
		const first = handle!.sessionId
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		expect(calls).toEqual(["start", "pause:true", "suspend:false"])
		expect(statuses()).toEqual(["active", "ended"])
		setVisibility("visible")
		await flushMicrotasks()
		expect(handle!.sessionId).not.toBe(first)
		expect(calls).toEqual(["start", "pause:true", "suspend:false", "start"])
		expect(last().session_id).toBe(handle!.sessionId)
	})

	it("detaches without posting on a consent revoke while paused", async () => {
		const { calls, hooks } = pausing()
		const handle = start(hooks)
		setVisibility("hidden")
		await handle!.shutdown({ flush: false })
		expect(calls).toEqual(["start", "pause:true", "suspend:false"])
		expect(statuses()).toEqual(["active", "ended"])
	})
})

describe("a session rotated while the tab is hidden", () => {
	it("starts the new run paused: ended row, no heartbeat, capture stopped at the idle timeout", async () => {
		const calls: string[] = []
		const handle = start({
			onStart: (record) => void calls.push(`start:${record.id}`),
			onSuspend: (options) => void calls.push(`suspend:${options.keepalive}`),
			onPause: () => void calls.push("pause"),
		})
		const first = handle!.sessionId
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		posted = []
		calls.length = 0

		// A background span resolves the expired session, which rotates it.
		getSession()
		await flushMicrotasks()
		const second = handle!.sessionId
		expect(second).not.toBe(first)
		expect(calls).toEqual([`start:${second}`])
		expect(posted.map((p) => [p.row.session_id, p.row.status, p.keepalive])).toEqual([
			[second, "ended", true],
		])

		// No heartbeat while hidden, and the hidden run is ended once it would have gone idle.
		vi.advanceTimersByTime(31 * MINUTE)
		expect(posted).toHaveLength(1)
		expect(calls).toEqual([`start:${second}`, "suspend:false"])
	})

	it("resumes the new session with an active row when the tab is shown in time", async () => {
		const handle = start()
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		getSession()
		await flushMicrotasks()
		const second = handle!.sessionId
		posted = []

		setVisibility("visible")
		expect(statuses()).toEqual(["active"])
		expect(last().session_id).toBe(second)
		vi.advanceTimersByTime(HEARTBEAT)
		expect(statuses()).toEqual(["active", "active"])
	})

	it("posts a final ended row with trace ids collected while paused when the tab closes", async () => {
		const traceIds: string[] = ["trace-1"]
		const handle = startSessionLifecycle(
			{ serviceName: "web", getTraceIds: () => [...traceIds] },
			{ recorded: false, post: (row, keepalive) => void posted.push({ row, keepalive }) },
		)
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		getSession()
		await flushMicrotasks()
		const second = handle!.sessionId
		posted = []

		// Another background span lands on the paused run, then the tab closes without being shown.
		traceIds.push("trace-2")
		windowListeners.dispatch("pagehide")
		expect(posted.map((p) => [p.row.session_id, p.row.status, p.keepalive])).toEqual([
			[second, "ended", true],
		])
		expect(last().trace_ids).toEqual(["trace-1", "trace-2"])
	})

	it("does not re-post an unchanged ended row when a paused run stops", async () => {
		start()
		setVisibility("hidden")
		vi.advanceTimersByTime(31 * MINUTE)
		getSession()
		await flushMicrotasks()
		posted = []

		windowListeners.dispatch("pagehide")
		expect(posted).toEqual([])
	})
})

describe("row contents", () => {
	it("reports the live exit path and page view count, not the session's first page", () => {
		start()
		expect(last().page_views).toBe(0)

		noteNavigation("https://app.example/pricing")
		noteNavigation("https://app.example/docs")
		vi.advanceTimersByTime(HEARTBEAT)

		expect(last().status).toBe("active")
		expect(last().exit_path).toBe("/docs")
		expect(last().page_views).toBe(2)
	})

	it("carries the owner's click tally across a suspend without double counting", () => {
		let clicks = 0
		start({ clicksSinceStart: () => clicks })

		clicks = 3
		setVisibility("hidden")
		expect(last().click_count).toBe(3)
		// Written back to the record, which is what survives the suspend.
		expect(peekSession()?.clickCount).toBe(3)

		// Capture restarts from zero on resume; the persisted total is the base.
		clicks = 0
		setVisibility("visible")
		expect(last().click_count).toBe(3)
		clicks = 2
		vi.advanceTimersByTime(HEARTBEAT)
		expect(last().click_count).toBe(5)
	})

	it("counts a rotated session's errors from zero while the old session's sink is still live", async () => {
		const sinkFor = (sessionId: string, errors: number) => ({
			sink: {
				sessionId,
				getClickCount: () => 0,
				getErrorCount: () => errors,
				getPageViews: () => 0,
				flush: () => Promise.resolve(),
				stop: () => {},
			},
			sessionId,
		})
		const globals = globalThis as Record<string, unknown>
		const handle = start()
		globals.__MAPLE_SESSION_EVENT_SINK__ = sinkFor(handle!.sessionId, 12)

		// The sink is swapped on its next emit, after the lifecycle has re-armed.
		rotateSession()
		await flushMicrotasks()
		globals.__MAPLE_SESSION_EVENT_SINK__ = sinkFor(handle!.sessionId, 2)
		vi.advanceTimersByTime(HEARTBEAT)

		expect(last().session_id).toBe(handle!.sessionId)
		expect(last().error_count).toBe(2)
		delete globals.__MAPLE_SESSION_EVENT_SINK__
	})
})

describe("shutdown", () => {
	it("posts a final ended row and stops the heartbeat", async () => {
		const handle = start()
		await handle!.shutdown()
		expect(statuses()).toEqual(["active", "ended"])
		expect(Arr.getUnsafe(posted, 1).keepalive).toBe(true)

		vi.advanceTimersByTime(5 * HEARTBEAT)
		expect(posted).toHaveLength(2)
	})

	it("detaches without posting when told not to flush (consent revoke)", async () => {
		const suspends: SessionSuspendOptions[] = []
		const handle = start({ onSuspend: (options) => void suspends.push(options) })
		await handle!.shutdown({ flush: false })

		expect(statuses()).toEqual(["active"])
		expect(suspends).toEqual([{ flush: false, keepalive: false }])
		// Listeners are gone: a late hide signal cannot revive the lifecycle.
		windowListeners.dispatch("pagehide")
		expect(statuses()).toEqual(["active"])
	})

	it("awaits the owner's flush", async () => {
		let flushed = false
		const handle = start({
			onSuspend: async () => {
				await Promise.resolve()
				flushed = true
			},
		})
		await handle!.shutdown()
		expect(flushed).toBe(true)
	})
})
