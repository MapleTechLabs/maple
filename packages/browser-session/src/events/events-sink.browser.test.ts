// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../session/session", () => ({
	markActivity: vi.fn(),
	noteNavigation: vi.fn(),
}))
vi.mock("../platform/transport", async (importOriginal) => {
	const original = await importOriginal<typeof import("../platform/transport")>()
	const postSessionEvents = vi.fn<typeof original.postSessionEvents>(async () => "accepted")
	return {
		...original,
		postSessionEvents,
		// One request per flush, answered as the `postSessionEvents` mock says.
		postSessionEventParts: vi.fn<typeof original.postSessionEventParts>(
			async (config, rows, keepalive) => [
				{ outcome: await postSessionEvents(config, rows, keepalive), rows },
			],
		),
	}
})

const { getActiveSink, onSessionEvent, resetSinkForTests, setActiveTraceIdProvider, startEventSink } =
	await import("./events-sink")
const { track } = await import("./track")
const { postSessionEventParts, postSessionEvents } = await import("../platform/transport")
const session = await import("../session/session")
const { resetVisitorCacheForTests, setVisitorTracking } = await import("../identity/visitor")
const { configurePrivacy, mayPersistIdentifier, resetConsentForTests } = await import("../identity/consent")
const { COOKIELESS_VISITOR_ID } = await import("../identity/row-visitor")

const CONFIG = {
	endpoint: "https://ingest.test",
	ingestKey: "k",
	sdk: "maple-test/0.0.0",
	maskAllInputs: false,
	maskAllText: false,
}

// The sink runs on every page load, sampled for replay or not. These pin the
// counters it is responsible for feeding — the ones the Sessions UI reads —
// against the regression where they only worked on the sampled replay path.
describe("startEventSink baseline counters", () => {
	beforeEach(() => {
		resetSinkForTests()
		document.body.innerHTML = ""
	})

	it("counts uncaught errors without any replay capture installed", () => {
		const sink = startEventSink(CONFIG, "sess-1")
		window.dispatchEvent(new ErrorEvent("error", { message: "boom" }))

		expect(sink.getErrorCount()).toBe(1)
		sink.stop()
	})

	it("counts no error the SDK's filter calls noise, so the session has no errors", () => {
		const notice = "ResizeObserver loop completed with undelivered notifications."
		const sink = startEventSink({ ...CONFIG, isErrorNoise: (error) => error === notice }, "sess-noise")
		window.dispatchEvent(new ErrorEvent("error", { message: notice }))
		expect(sink.getErrorCount()).toBe(0)

		window.dispatchEvent(new ErrorEvent("error", { message: "boom" }))
		expect(sink.getErrorCount()).toBe(1)
		sink.stop()
	})

	it("counts unhandled rejections as errors", () => {
		const sink = startEventSink(CONFIG, "sess-2")
		window.dispatchEvent(new Event("unhandledrejection"))

		expect(sink.getErrorCount()).toBe(1)
		sink.stop()
	})

	it("survives history.pushState being invoked detached from history", () => {
		const sink = startEventSink(CONFIG, "sess-nav")
		// A router that captured the method reference calls it with no receiver;
		// the native method would throw "Illegal invocation" through our wrapper.
		const push = history.pushState
		expect(() => push.call(undefined, null, "", "/detached")).not.toThrow()
		expect(location.pathname).toBe("/detached")
		sink.stop()
	})

	it("counts clicks without any replay capture installed", () => {
		const sink = startEventSink(CONFIG, "sess-3")
		const button = document.createElement("button")
		document.body.appendChild(button)
		button.click()
		button.click()

		expect(sink.getClickCount()).toBe(2)
		sink.stop()
	})

	it("counts each click exactly once", () => {
		// Regression: errors and interactions used to be installed by the
		// replay-only capture module. Now that the sink owns them, the replay path
		// must not install a second listener on top.
		const sink = startEventSink(CONFIG, "sess-4")
		const button = document.createElement("button")
		document.body.appendChild(button)
		button.click()

		expect(sink.getClickCount()).toBe(1)
		sink.stop()
	})

	it("stops counting once the sink is stopped", () => {
		const sink = startEventSink(CONFIG, "sess-5")
		sink.stop()

		window.dispatchEvent(new ErrorEvent("error", { message: "boom" }))
		const button = document.createElement("button")
		document.body.appendChild(button)
		button.click()

		expect(sink.getErrorCount()).toBe(0)
		expect(sink.getClickCount()).toBe(0)
	})
})

// Every row carries the person key funnels group on. Resolved when the row is
// built, so a late `identify()` still lands on the buffered page view.
describe("startEventSink identity stamping", () => {
	const postedRows = () => vi.mocked(postSessionEvents).mock.calls.flatMap(([, rows]) => rows)

	beforeEach(() => {
		resetSinkForTests()
		resetVisitorCacheForTests()
		window.localStorage.clear()
		vi.mocked(postSessionEvents).mockClear()
	})

	it("stamps visitor_id, user_id and group_id on every row", async () => {
		const sink = startEventSink(
			{ ...CONFIG, getIdentity: () => ({ id: "user_1", groupId: "org_1", traits: {} }) },
			"sess-id-1",
		)
		sink.emit({ type: "custom", message: "signup_completed" })
		await sink.flush()

		const rows = postedRows()
		expect(rows.length).toBeGreaterThan(0)
		for (const row of rows) {
			expect(row.session_id).toBe("sess-id-1")
			expect(row.user_id).toBe("user_1")
			expect(row.group_id).toBe("org_1")
			expect(typeof row.visitor_id).toBe("string")
			expect(row.visitor_id).not.toBe("")
		}
		sink.stop()
	})

	it("reads identity when the row is built, so identify() after emit still applies", async () => {
		let identity: { id: string; traits: Record<string, string> } | undefined
		const sink = startEventSink({ ...CONFIG, getIdentity: () => identity }, "sess-id-2")
		sink.emit({ type: "custom", message: "before_identify" })
		identity = { id: "user_late", traits: {} }
		await sink.flush()

		expect(postedRows().every((row) => row.user_id === "user_late")).toBe(true)
		sink.stop()
	})

	it("sends empty strings when there is no identity and visitor tracking is off", async () => {
		setVisitorTracking(false)
		const sink = startEventSink(CONFIG, "sess-id-3")
		sink.emit({ type: "custom", message: "anon" })
		await sink.flush()

		const rows = postedRows()
		expect(rows.length).toBeGreaterThan(0)
		for (const row of rows) {
			expect(row.visitor_id).toBe("")
			expect(row.user_id).toBe("")
			expect(row.group_id).toBe("")
		}
		sink.stop()
	})

	describe("cookieless persistence", () => {
		afterEach(() => resetConsentForTests())

		const rowsFor = async (sessionId: string): Promise<ReadonlyArray<Record<string, unknown>>> => {
			setVisitorTracking(mayPersistIdentifier())
			const sink = startEventSink(CONFIG, sessionId)
			sink.emit({ type: "custom", message: "signup_completed" })
			await sink.flush()
			sink.stop()
			return postedRows()
		}

		it("asks the gateway for a visitor id and stores nothing", async () => {
			window.sessionStorage.clear()
			document.cookie.split(";").forEach((pair) => {
				const name = pair.split("=")[0]?.trim()
				if (name) document.cookie = `${name}=; max-age=0; path=/`
			})
			configurePrivacy({ persistence: "cookieless" })
			const rows = await rowsFor("sess-cookieless-1")

			expect(rows.length).toBeGreaterThan(0)
			expect(rows.every((row) => row.visitor_id === COOKIELESS_VISITOR_ID)).toBe(true)
			expect(window.localStorage.length).toBe(0)
			expect(window.sessionStorage.length).toBe(0)
			expect(document.cookie).toBe("")
		})

		it("sends an empty visitor id while consent is not granted", async () => {
			configurePrivacy({ persistence: "cookieless", requireConsent: true })
			const rows = await rowsFor("sess-cookieless-2")

			expect(rows.length).toBeGreaterThan(0)
			expect(rows.every((row) => row.visitor_id === "")).toBe(true)
		})
	})
})

// A flush that gets no response while the page stays in view is the one failure
// the sink resends. `session_events` has no dedup, so every other one is a drop.
describe("startEventSink resend after a failed flush", () => {
	const post = vi.mocked(postSessionEvents)
	const rowsOf = (call: number) => post.mock.calls[call]?.[1] ?? []
	const messagesOf = (call: number) => rowsOf(call).map((row) => row.message)

	beforeEach(() => {
		resetSinkForTests()
		post.mockReset().mockResolvedValue("accepted")
	})

	it("resends the same rows once, with the next flush", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-1")
		post.mockResolvedValueOnce("failed").mockResolvedValueOnce("failed")
		sink.emit({ type: "custom", message: "first" })
		await sink.flush()
		await new Promise((resolve) => setTimeout(resolve, 5))
		sink.emit({ type: "custom", message: "second" })
		await sink.flush()
		await sink.flush()
		await sink.flush()

		// Unchanged from the first attempt (same seq and timestamp), ahead of the newer row.
		expect(rowsOf(1).slice(0, rowsOf(0).length)).toEqual(rowsOf(0))
		// The second failure re-queues only the row that had not been resent yet.
		expect(messagesOf(2)).toEqual(["second"])
		expect(post).toHaveBeenCalledTimes(3)
		sink.stop()
	})

	it("keeps one POST in flight, sending what arrived meanwhile right after it", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-2")
		let settle = () => {}
		post.mockImplementationOnce(() => new Promise((resolve) => (settle = () => resolve("failed"))))
		sink.emit({ type: "custom", message: "first" })
		const first = sink.flush()
		sink.emit({ type: "custom", message: "second" })
		const second = sink.flush()
		expect(post).toHaveBeenCalledTimes(1)
		settle()
		await Promise.all([first, second])

		// The follow-up carries the failed rows once more and the newer one.
		expect(post).toHaveBeenCalledTimes(2)
		expect(
			rowsOf(1)
				.map((row) => row.seq)
				.sort(),
		).toEqual([0, 1, 2])
		sink.stop()
	})

	it("does not resend a batch ingest answered, whatever the status", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-3")
		post.mockResolvedValueOnce("rejected")
		await sink.flush()
		await sink.flush()

		expect(post).toHaveBeenCalledTimes(1)
		sink.stop()
	})

	it("does not re-queue a keepalive flush", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-4")
		post.mockResolvedValueOnce("failed")
		await sink.flush(true)
		await sink.flush()

		expect(post).toHaveBeenCalledTimes(1)
		sink.stop()
	})

	it("keeps queued rows out of a keepalive flush, for the next periodic one", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-5")
		post.mockResolvedValueOnce("failed")
		sink.emit({ type: "custom", message: "first" })
		await sink.flush()
		sink.emit({ type: "custom", message: "second" })
		await sink.flush(true)
		await sink.flush()

		expect(messagesOf(1)).toEqual(["second"])
		expect(rowsOf(2)).toEqual(rowsOf(0))
		sink.stop()
	})

	// The page going away cuts the POST off whether or not ingest stored it.
	it.each(["beforeunload", "visibilitychange", "pagehide"])(
		"does not re-queue a flush in flight across %s",
		async (type) => {
			const sink = startEventSink(CONFIG, `sess-retry-${type}`)
			post.mockImplementationOnce(async () => {
				document.dispatchEvent(new Event(type, { bubbles: true }))
				return "failed"
			})
			await sink.flush()
			await sink.flush()

			expect(post).toHaveBeenCalledTimes(1)
			sink.stop()
		},
	)

	it("does not re-queue a flush cut off by the unload of an already hidden page", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-hidden")
		// Hidden before the POST starts, so the unload brings no `visibilitychange`.
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))
		post.mockImplementationOnce(async () => {
			window.dispatchEvent(new Event("pagehide"))
			return "failed"
		})
		await sink.flush()
		await sink.flush()

		expect(post).toHaveBeenCalledTimes(1)
		sink.stop()
	})

	it("keeps the queue and resends as usual after a navigation that was cancelled", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-cancelled")
		post.mockResolvedValueOnce("failed").mockResolvedValueOnce("failed")
		await sink.flush()
		// The navigation starts and the user stays: no `pagehide` follows.
		window.dispatchEvent(new Event("beforeunload"))
		sink.emit({ type: "custom", message: "later" })
		await sink.flush()
		await sink.flush()

		expect(rowsOf(1).slice(0, rowsOf(0).length)).toEqual(rowsOf(0))
		expect(messagesOf(2)).toEqual(["later"])
		sink.stop()
	})

	it("drops queued rows on pagehide", async () => {
		// A navigation can abort the POST before `pagehide` fires.
		const sink = startEventSink(CONFIG, "sess-retry-6")
		post.mockResolvedValueOnce("failed")
		await sink.flush()
		window.dispatchEvent(new Event("pagehide"))
		await sink.flush()

		expect(post).toHaveBeenCalledTimes(1)
		sink.stop()
	})

	it("backs off after ingest asks for a retry, then resends those rows once", async () => {
		vi.useFakeTimers()
		try {
			const sink = startEventSink(CONFIG, "sess-retry-backoff")
			post.mockResolvedValueOnce("retry")
			sink.emit({ type: "custom", message: "first" })
			await sink.flush()
			await sink.flush()
			expect(post).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(5_000)
			await sink.flush()
			expect(post).toHaveBeenCalledTimes(2)
			expect(rowsOf(1)).toEqual(rowsOf(0))
			sink.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("sends rows ingest asked to retry with the keepalive flush, even after pagehide", async () => {
		const sink = startEventSink(CONFIG, "sess-retry-unload")
		post.mockResolvedValueOnce("retry")
		sink.emit({ type: "custom", message: "first" })
		await sink.flush()
		window.dispatchEvent(new Event("pagehide"))
		await sink.flush(true)
		expect(rowsOf(1)).toEqual(rowsOf(0))
		expect(post.mock.calls[1]?.[2]).toBe(true)
		sink.stop()
	})

	it("keeps rows a keepalive flush got a retry answer for, when the page stays (a tab switch)", async () => {
		vi.useFakeTimers()
		try {
			const sink = startEventSink(CONFIG, "sess-retry-hidden")
			post.mockResolvedValueOnce("retry")
			sink.emit({ type: "custom", message: "first" })
			await sink.flush(true)
			await vi.advanceTimersByTimeAsync(5_000)
			await sink.flush()
			expect(post).toHaveBeenCalledTimes(2)
			expect(rowsOf(1)).toEqual(rowsOf(0))
			sink.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("stops buffering for the page once ingest refuses the key", async () => {
		const sink = startEventSink(CONFIG, "sess-refused")
		post.mockResolvedValueOnce("refused")
		await sink.flush()
		sink.emit({ type: "custom", message: "later" })
		await sink.flush()
		await sink.flush(true)
		expect(post).toHaveBeenCalledTimes(1)
		sink.stop()
	})
})

// A rotated session's sink must not take its unsent rows down with it, nor send
// any of them twice: `session_events` has no dedup.
describe("startEventSink session rotation", () => {
	const post = vi.mocked(postSessionEvents)
	const parts = vi.mocked(postSessionEventParts)
	const sent = (message: string) =>
		parts.mock.calls.flatMap(([, rows]) => rows).filter((row) => row.message === message)

	beforeEach(() => {
		resetSinkForTests()
		post.mockReset().mockResolvedValue("accepted")
		parts.mockClear()
	})

	it("rotates past a sink an older SDK copy published without a handover, flushing it as that copy did", () => {
		const legacy = startEventSink(CONFIG, "sess-legacy-old")
		Reflect.set(globalThis, "__MAPLE_SESSION_EVENT_SINK__", {
			sessionId: "sess-legacy-old",
			sink: legacy,
		})
		legacy.emit({ type: "custom", message: "legacy-row" })
		const next = startEventSink(CONFIG, "sess-legacy-new")

		expect(getActiveSink()).toBe(next)
		expect(sent("legacy-row")).toHaveLength(1)
		const button = document.createElement("button")
		document.body.appendChild(button)
		button.click()
		expect([legacy.getClickCount(), next.getClickCount()]).toEqual([0, 1])
		next.stop()
	})

	it("gives rows never sent before the rotation their one retry on the next sink", async () => {
		vi.useFakeTimers()
		try {
			const old = startEventSink(CONFIG, "sess-rotate-unsent-old")
			post.mockResolvedValueOnce("retry").mockResolvedValueOnce("retry")
			old.emit({ type: "custom", message: "attempted" })
			await old.flush()
			old.emit({ type: "custom", message: "checkout" })
			const next = startEventSink(CONFIG, "sess-rotate-unsent-new")
			await vi.advanceTimersByTimeAsync(5_000)
			await vi.advanceTimersByTimeAsync(10_000)
			await next.flush()

			// `attempted` had its retry in the next sink's first POST; `checkout` had not.
			expect(sent("attempted")).toHaveLength(2)
			expect(sent("checkout")).toHaveLength(2)
			expect(sent("checkout")[1]?.session_id).toBe("sess-rotate-unsent-old")
			next.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("passes on only the part of a split keepalive flush that ingest asked to retry", async () => {
		vi.useFakeTimers()
		try {
			const old = startEventSink(CONFIG, "sess-rotate-split-old")
			let answer = () => {}
			parts.mockImplementationOnce(
				(_config, rows) =>
					new Promise((resolve) => {
						answer = () =>
							resolve([
								{ outcome: "accepted", rows: rows.slice(0, -1) },
								{ outcome: "retry", rows: rows.slice(-1) },
							])
					}),
			)
			old.emit({ type: "custom", message: "stored-part" })
			old.emit({ type: "custom", message: "retry-part" })
			const flushing = old.flush(true)
			const next = startEventSink(CONFIG, "sess-rotate-split-new")
			answer()
			await flushing
			await vi.advanceTimersByTimeAsync(5_000)
			await next.flush()

			expect(sent("stored-part")).toHaveLength(1)
			expect(sent("retry-part")).toHaveLength(2)
			next.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("forwards a late answer through a sink that rotated again and finished its own POSTs", async () => {
		vi.useFakeTimers()
		try {
			const first = startEventSink(CONFIG, "sess-chain-a")
			let answer = (_: "retry") => {}
			post.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
			first.emit({ type: "custom", message: "late" })
			const flushing = first.flush()
			startEventSink(CONFIG, "sess-chain-b")
			const last = startEventSink(CONFIG, "sess-chain-c")
			answer("retry")
			await flushing
			await vi.advanceTimersByTimeAsync(5_000)
			await last.flush()

			expect(sent("late")).toHaveLength(2)
			expect(sent("late")[1]?.session_id).toBe("sess-chain-a")
			last.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("hands rows held back by ingest's backoff to the next session's sink, which sends them once", async () => {
		vi.useFakeTimers()
		try {
			const old = startEventSink(CONFIG, "sess-rotate-old")
			post.mockResolvedValueOnce("retry")
			old.emit({ type: "custom", message: "refused-once" })
			await old.flush()
			old.emit({ type: "custom", message: "buffered" })
			const next = startEventSink(CONFIG, "sess-rotate-new")
			await vi.advanceTimersByTimeAsync(5_000)
			await next.flush()

			expect(sent("refused-once")).toHaveLength(2)
			expect(sent("buffered")).toHaveLength(1)
			expect(sent("buffered")[0]?.session_id).toBe("sess-rotate-old")
			next.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("passes on the rows of a POST in flight at the rotation that ingest asks to retry", async () => {
		vi.useFakeTimers()
		try {
			const old = startEventSink(CONFIG, "sess-rotate-old-2")
			let answer = (_: "retry" | "accepted") => {}
			post.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
			old.emit({ type: "custom", message: "in-flight" })
			const flushing = old.flush()
			const next = startEventSink(CONFIG, "sess-rotate-new-2")
			answer("retry")
			await flushing
			await vi.advanceTimersByTimeAsync(5_000)
			await next.flush()

			expect(sent("in-flight")).toHaveLength(2)
			expect(sent("in-flight")[1]?.session_id).toBe("sess-rotate-old-2")
			next.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("sends a POST in flight at the rotation only once when ingest stores it", async () => {
		const old = startEventSink(CONFIG, "sess-rotate-old-3")
		let answer = (_: "accepted") => {}
		post.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
		old.emit({ type: "custom", message: "stored" })
		const flushing = old.flush()
		const next = startEventSink(CONFIG, "sess-rotate-new-3")
		answer("accepted")
		await flushing
		await next.flush()
		await next.flush()

		expect(sent("stored")).toHaveLength(1)
		next.stop()
	})

	it("keeps the backoff ingest asked for across a rotation that leaves no rows behind", async () => {
		vi.useFakeTimers()
		try {
			const old = startEventSink(CONFIG, "sess-backoff-old")
			post.mockResolvedValueOnce("retry").mockResolvedValueOnce("retry")
			old.emit({ type: "custom", message: "dropped-after-retry" })
			await old.flush()
			await vi.advanceTimersByTimeAsync(5_000)
			// The second retry answer doubled the backoff to 10s and kept no rows.
			const next = startEventSink(CONFIG, "sess-backoff-new")
			next.emit({ type: "custom", message: "waits" })
			await next.flush()
			expect(sent("waits")).toHaveLength(0)

			await vi.advanceTimersByTimeAsync(10_000)
			await next.flush()
			expect(sent("waits")).toHaveLength(1)
			next.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("sends a track() made during the replacement's first page view once, from the replacement", async () => {
		const markActivity = vi.mocked(session.markActivity)
		const old = startEventSink(CONFIG, "sess-reentry-old")
		let tracked = false
		const unsubscribe = onSessionEvent((ev) => {
			if (ev.type !== "navigation" || tracked) return
			tracked = true
			track("during-start")
		})
		markActivity.mockReturnValue({
			id: "sess-reentry-new",
			startedAt: Date.now(),
			lastActivityAt: Date.now(),
			chunkSeq: 0,
		})
		try {
			old.emit({ type: "click", targetSelector: "button" })
			const next = getActiveSink()
			await next?.flush()

			expect(next?.sessionId).toBe("sess-reentry-new")
			expect(next?.getPageViews()).toBe(1)
			expect(sent("during-start")).toHaveLength(1)
			expect(sent("during-start")[0]?.session_id).toBe("sess-reentry-new")
			next?.stop()
		} finally {
			unsubscribe()
			markActivity.mockReset()
		}
	})

	it("keeps a sink's rows on its own endpoint and key when another config takes over", async () => {
		const old = startEventSink(CONFIG, "sess-channel-old")
		old.emit({ type: "custom", message: "tenant-a" })
		const next = startEventSink(
			{ ...CONFIG, endpoint: "https://other.test", ingestKey: "other-key" },
			"sess-channel-new",
		)
		await next.flush()

		const channels = parts.mock.calls
			.filter(([, rows]) => rows.some((row) => row.message === "tenant-a"))
			.map(([config]) => [config.endpoint, config.ingestKey])
		expect(channels).toEqual([["https://ingest.test", "k"]])
		next.stop()
	})

	it("re-queues nothing on a sink stopped with its POST in flight", async () => {
		const sink = startEventSink(CONFIG, "sess-stopped")
		let answer = (_: "failed") => {}
		post.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
		sink.emit({ type: "custom", message: "last" })
		const flushing = sink.flush()
		sink.stop()
		answer("failed")
		await flushing
		await sink.flush()
		await sink.flush(true)

		expect(sent("last")).toHaveLength(1)
		expect(post).toHaveBeenCalledTimes(1)
	})
})

describe("startEventSink in an error loop", () => {
	const post = vi.mocked(postSessionEvents)

	beforeEach(() => {
		resetSinkForTests()
		post.mockReset().mockResolvedValue("accepted")
	})

	it("keeps a few of an error repeated every frame, while still counting them all", async () => {
		const sink = startEventSink(CONFIG, "sess-loop")
		for (let frame = 0; frame < 120; frame++) {
			sink.emit({
				type: "error",
				message: "Cannot read properties of undefined",
				errorStack: "at tick",
			})
		}
		sink.emit({ type: "error", message: "a different error" })
		await sink.flush()
		const rows = post.mock.calls.flatMap((call) => call[1])
		const errors = rows.filter((row) => row.type === "error").map((row) => row.message)
		expect(errors).toEqual([
			...Array.from({ length: 5 }, () => "Cannot read properties of undefined"),
			"a different error",
		])
		expect(sink.getErrorCount()).toBe(121)
		sink.stop()
	})
})

describe("startEventSink activity", () => {
	beforeEach(() => {
		resetSinkForTests()
		vi.mocked(session.markActivity).mockClear()
		vi.mocked(postSessionEvents).mockReset().mockResolvedValue("accepted")
	})

	it("treats only what a person does as activity, and drops page noise once the session is idle", async () => {
		const sink = startEventSink(CONFIG, "sess-activity")
		vi.mocked(session.markActivity).mockClear()
		sink.emit({ type: "console", level: "log", message: "poll" })
		sink.emit({ type: "network", net: { method: "GET", url: "/poll", status: 200, durationMs: 3 } })
		sink.emit({ type: "click", targetSelector: "button" })
		expect(vi.mocked(session.markActivity).mock.calls).toEqual([["passive"], ["passive"], ["input"]])

		// The stored session has gone idle.
		vi.mocked(session.markActivity).mockReturnValueOnce(null)
		sink.emit({ type: "console", level: "log", message: "poll while idle" })
		await sink.flush()
		const messages = vi
			.mocked(postSessionEvents)
			.mock.calls.flatMap((call) => call[1].map((row) => row.message))
		expect(messages).not.toContain("poll while idle")
		expect(messages).toContain("poll")
		sink.stop()
	})
})

// A row is built when it is sent, up to a minute after the event. It must still
// say when and where the event happened.
describe("startEventSink event stamping", () => {
	const postedRows = () => vi.mocked(postSessionEvents).mock.calls.flatMap(([, rows]) => rows)
	const path = (row: Record<string, unknown>): string => new URL(String(row.url)).pathname

	beforeEach(() => {
		resetSinkForTests()
		vi.mocked(postSessionEvents).mockReset().mockResolvedValue("accepted")
		history.replaceState(null, "", "/cart")
	})

	it("keeps the time and page of an event flushed after a navigation", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
		vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"))
		try {
			const sink = startEventSink(CONFIG, "sess-stamp")
			// The click that sends the app to the next page.
			sink.emit({ type: "click", targetSelector: "button#checkout" })
			vi.setSystemTime(new Date("2026-03-01T10:00:04.000Z"))
			history.pushState(null, "", "/checkout")
			vi.setSystemTime(new Date("2026-03-01T10:00:30.000Z"))
			await sink.flush()

			const click = postedRows().find((row) => row.type === "click")
			expect(click?.timestamp).toBe("2026-03-01 10:00:00.000")
			expect(click && path(click)).toBe("/cart")
			const navigation = postedRows().find(
				(row) => row.type === "navigation" && path(row) === "/checkout",
			)
			expect(navigation?.timestamp).toBe("2026-03-01 10:00:04.000")
			sink.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	it("records a page view for a return from the back/forward cache, not for the first show", async () => {
		const sink = startEventSink(CONFIG, "sess-bfcache")
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }))
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
		await sink.flush()
		sink.stop()

		const views = postedRows().filter((row) => row.type === "navigation")
		expect(views.map(path)).toEqual(["/cart", "/cart"])
	})

	it("reads the active trace when the event happens, not when it is sent", async () => {
		const sink = startEventSink(CONFIG, "sess-trace")
		setActiveTraceIdProvider(() => "0af7651916cd43dd8448eb211c80319c")
		try {
			sink.emit({ type: "click", targetSelector: "button" })
		} finally {
			// The span has ended by the time the flush timer runs.
			setActiveTraceIdProvider(() => undefined)
		}
		await sink.flush()

		expect(postedRows().find((row) => row.type === "click")?.trace_id).toBe(
			"0af7651916cd43dd8448eb211c80319c",
		)
		sink.stop()
	})
})

describe("startEventSink history wrapper", () => {
	beforeEach(() => resetSinkForTests())

	it("leaves a router's history wrapper working after the sink stops", () => {
		const sink = startEventSink(CONFIG, "sess-history")
		const underneath = history.pushState
		const routed: string[] = []
		const routerPush: History["pushState"] = function (this: History, data, unused, url) {
			routed.push(String(url))
			underneath.call(this, data, unused, url)
		}
		history.pushState = routerPush
		sink.stop()
		expect(history.pushState).toBe(routerPush)
		history.pushState(null, "", "/after-stop")
		expect(routed).toEqual(["/after-stop"])
		expect(location.pathname).toBe("/after-stop")
		// Restart under the router: the wrapper underneath is reused, not stacked.
		const next = startEventSink(CONFIG, "sess-history-2")
		expect(history.pushState).toBe(routerPush)
		history.pushState(null, "", "/counted")
		expect(next.getPageViews()).toBe(2)
		next.stop()
		history.pushState = underneath
	})
})
