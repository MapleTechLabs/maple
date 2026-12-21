// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
// BOUNDARY-FILE: Test doubles mirror intentionally untyped external callbacks.
import * as DateTime from "effect/DateTime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as Arr from "effect/Array"

// rrweb touches the DOM at import time in a real browser; here we only need the
// emit callback and the takeFullSnapshot recovery hook.
type EmitFn = (event: unknown, isCheckout?: boolean) => void
let emitRef: EmitFn | undefined
const takeFullSnapshot = vi.fn()
const stopFn = vi.fn()

let recordOptions: Record<string, unknown> | undefined
vi.mock("rrweb", () => {
	const record = (options: { emit: EmitFn } & Record<string, unknown>) => {
		emitRef = options.emit
		recordOptions = options
		return stopFn
	}
	record.takeFullSnapshot = takeFullSnapshot
	return { record }
})

vi.mock("../session/session", () => ({
	markActivity: vi.fn(),
}))

vi.mock("../session/replay-session-state", () => ({
	isReplayHalted: vi.fn(() => false),
	markReplayHalted: vi.fn(),
	nextChunkSeq: vi.fn(() => 1),
}))

interface PostedChunk {
	meta: {
		sessionId: string
		chunkSeq: number
		isCheckpoint: boolean
		eventCount: number
		durationMs: number
	}
	body: string
	keepalive: boolean
}
const posted: PostedChunk[] = []
// What the mocked ingest answers the next uploads with; defaults to accepted.
const outcomes: Array<"accepted" | "rejected" | "exhausted" | "failed"> = []

vi.mock("./blob-transport", () => ({
	// Identity "gzip" so tests can read the serialized payload directly.
	gzip: vi.fn(async (bytes: Uint8Array) => bytes),
	gzipStored: vi.fn((bytes: Uint8Array) => bytes),
	postSessionBlob: vi.fn(
		async (_config: unknown, meta: PostedChunk["meta"], bytes: Uint8Array, keepalive: boolean) => {
			posted.push({ meta, body: new TextDecoder().decode(bytes), keepalive })
			return outcomes.shift() ?? "accepted"
		},
	),
}))

vi.mock("../platform/transport", () => ({
	// The shared keepalive budget has room unless a test says otherwise.
	reserveKeepalive: vi.fn((): (() => void) | undefined => () => {}),
	warnDropped: vi.fn(),
}))

const { startBufferedRecording, startRecording } = await import("./record")
const { clearPendingChunk } = await import("../session/pending-chunk")
const { nextChunkSeq } = await import("../session/replay-session-state")
const { gzip, postSessionBlob } = await import("./blob-transport")
const { reserveKeepalive, warnDropped } = await import("../platform/transport")

const CONFIG = {
	endpoint: "https://ingest.example",
	ingestKey: "key",
	sdk: "maple-test/0.0.0",
	maskAllInputs: true,
	maskAllText: false,
}

const FULL_SNAPSHOT = 2
const INCREMENTAL = 3

const fullSnapshot = (timestamp: number) => ({ type: FULL_SNAPSHOT, timestamp, data: {} })
const incremental = (timestamp: number, payload = "x") => ({
	type: INCREMENTAL,
	timestamp,
	data: { source: 0, payload },
})
const META = 4
const meta = (timestamp: number) => ({
	type: META,
	timestamp,
	data: { href: "https://app.example/?token=abc" },
})
/** One rrweb snapshot: a Meta event, then the FullSnapshot. */
const snapshot = (timestamp: number) => {
	emitRef!(meta(timestamp), true)
	emitRef!(fullSnapshot(timestamp + 1), true)
}

const largeSnapshot = (timestamp: number, sizeMiB: number) => {
	emitRef!(meta(timestamp), true)
	emitRef!({ type: FULL_SNAPSHOT, timestamp, data: { blob: "m".repeat(sizeMiB * 1024 * 1024) } }, true)
}

describe("startRecording", () => {
	beforeEach(() => {
		posted.length = 0
		outcomes.length = 0
		stopFn.mockClear()
		emitRef = undefined
		takeFullSnapshot.mockClear()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("uploads nothing once stopped, so a consent revoke discards the buffer", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		emitRef!(fullSnapshot(1_000), true)
		emitRef!(incremental(2_000))

		// A revoke stops the recorder without flushing. Anything still buffered is
		// recorded user data that consent was just withdrawn for.
		recorder.stop()
		await recorder.flush()

		expect(posted).toEqual([])
	})

	it("cancels a scheduled idle flush on stop", async () => {
		const idleCallbacks: Array<() => void> = []
		let nextHandle = 1
		const cancelIdleCallback = vi.fn()
		vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
			idleCallbacks.push(cb)
			return nextHandle++
		})
		vi.stubGlobal("cancelIdleCallback", cancelIdleCallback)

		try {
			const recorder = startRecording(CONFIG, "session-1")
			emitRef!(fullSnapshot(1_000), true)

			// The periodic timer queues an idle flush; the revoke lands before the
			// browser gets round to running it.
			await vi.advanceTimersByTimeAsync(5_000)
			expect(idleCallbacks).toHaveLength(1)

			recorder.stop()
			expect(cancelIdleCallback).toHaveBeenCalledWith(1)

			// Belt and braces: even a callback the browser ran anyway must not post.
			Arr.getUnsafe(idleCallbacks, 0)()
			await vi.advanceTimersByTimeAsync(0)
			expect(posted).toEqual([])
		} finally {
			vi.unstubAllGlobals()
		}
	})

	describe("the chunk a page was flushing as it went away", () => {
		const PENDING_KEY = "maple.replay.pending"
		let storage: Map<string, string>
		let refuses: "setItem" | "removeItem" | undefined
		const refuse = (method: typeof refuses) => {
			if (refuses === method) throw new DOMException("refused", "QuotaExceededError")
		}
		const stored = () => storage.get(PENDING_KEY)

		beforeEach(() => {
			storage = new Map()
			refuses = undefined
			vi.stubGlobal("window", {
				sessionStorage: {
					getItem: (key: string) => storage.get(key) ?? null,
					setItem: (key: string, value: string) => {
						refuse("setItem")
						storage.set(key, value)
					},
					removeItem: (key: string) => {
						refuse("removeItem")
						storage.delete(key)
					},
				},
			})
		})

		afterEach(() => {
			vi.mocked(gzip).mockReset()
			vi.mocked(nextChunkSeq).mockReset()
			vi.unstubAllGlobals()
		})

		/** A compression that outlives the page; the returned function lets it finish. */
		const hangGzip = () => {
			let finish = () => {}
			vi.mocked(gzip).mockImplementationOnce(
				(bytes) => new Promise((resolve) => (finish = () => resolve(bytes))),
			)
			return () => finish()
		}

		/**
		 * Record two events and flush them on the way out, under `chunkSeq`. Larger
		 * than an unload chunk may be, so it takes the compressed, stored path.
		 */
		const unloadFlush = (sessionId: string, chunkSeq: number) => {
			const recorder = startRecording(CONFIG, sessionId)
			const finishGzip = hangGzip()
			vi.mocked(nextChunkSeq).mockReturnValueOnce(chunkSeq)
			emitRef!(fullSnapshot(1_000), true)
			emitRef!(incremental(2_500, "x".repeat(30 * 1024)))
			void recorder.flush(true)
			recorder.stop()
			return finishGzip
		}

		/** The next recorder start of `sessionId`, as a page load or a resume makes it. */
		const nextStart = async (sessionId = "session-1", config = CONFIG) => {
			startRecording(config, sessionId).stop()
			await vi.advanceTimersByTimeAsync(0)
		}

		const postedSeqs = () => posted.map((chunk) => chunk.meta.chunkSeq)

		/** An unload flush whose compression finishes with no room left in the keepalive budget. */
		const fullBudgetFlush = async () => {
			vi.mocked(reserveKeepalive).mockReturnValueOnce(undefined)
			unloadFlush("session-1", 7)()
			await vi.advanceTimersByTimeAsync(0)
			// Posted without keepalive now, it would die with the page after its stored
			// copy was gone. A page that went away never gets further than this.
			expect(posted).toEqual([])
			expect(stored()).toBeDefined()
		}

		it("stores a large checkpoint during backoff so a new recorder can recover it once", async () => {
			const recorder = startRecording(CONFIG, "session-1")
			snapshot(1_000)
			outcomes.push("failed")
			await recorder.flush()
			largeSnapshot(2_000, 3)
			vi.mocked(nextChunkSeq).mockReturnValueOnce(7)
			const finish = hangGzip()
			const stopped = recorder.flushAndStop(true)
			expect(stored()).toBeDefined()
			await nextStart()
			finish()
			await stopped
			expect(stored()).toBeUndefined()
			expect(postedSeqs()).toEqual([1, 7])
			expect(posted[1]?.meta).toMatchObject({ isCheckpoint: true, eventCount: 2 })
			expect(posted[1]?.body).toContain('"timestamp":2000')
		})

		it("waiting for keepalive room, is discarded by a consent revoke", async () => {
			await fullBudgetFlush()
			clearPendingChunk()
			await vi.advanceTimersByTimeAsync(1_000)
			expect(posted).toEqual([])
		})

		it("is discarded by a consent revoke while its flush or a later start is still compressing it", async () => {
			const finishFlush = unloadFlush("session-1", 7)
			clearPendingChunk()
			expect(stored()).toBeUndefined()
			finishFlush()
			await vi.advanceTimersByTimeAsync(0)

			unloadFlush("session-1", 8)
			const finishStart = hangGzip()
			await nextStart()
			clearPendingChunk()
			finishStart()
			await vi.advanceTimersByTimeAsync(0)
			expect(posted).toEqual([])
		})

		it("is sent only if it was recorded after consent was last withdrawn on this origin", async () => {
			// A revoke on another page of the origin, which no recorder of this tab saw.
			const revokedAt = DateTime.nowUnsafe().epochMilliseconds
			vi.stubGlobal("localStorage", { getItem: () => String(revokedAt) })
			unloadFlush("session-1", 7)
			await nextStart()
			expect(stored()).toBeUndefined()
			expect(posted).toEqual([])

			await vi.advanceTimersByTimeAsync(1)
			unloadFlush("session-1", 8)
			await nextStart()
			expect(postedSeqs()).toEqual([8])
		})

		it("is discarded when an earlier page stored it more than ten minutes ago", async () => {
			// Before this module loaded: stored by an earlier page of the tab.
			vi.setSystemTime(DateTime.nowUnsafe().epochMilliseconds - 60 * 60_000)
			unloadFlush("session-1", 7)
			await vi.advanceTimersByTimeAsync(9 * 60_000)
			await nextStart()
			expect(postedSeqs()).toEqual([7])

			unloadFlush("session-1", 8)
			await vi.advanceTimersByTimeAsync(10 * 60_000 + 1)
			await nextStart()
			expect(stored()).toBeUndefined()
			expect(postedSeqs()).toEqual([7])
		})
	})
})

describe("startBufferedRecording", () => {
	beforeEach(() => {
		posted.length = 0
		outcomes.length = 0
		stopFn.mockClear()
		emitRef = undefined
	})

	it("uploads nothing until drained, then the last two snapshots' segments as checkpoints", async () => {
		const recorder = startBufferedRecording(CONFIG, "session-1")
		emitRef!(incremental(500))
		snapshot(1_000)
		emitRef!(incremental(1_500))
		snapshot(31_000)
		emitRef!(incremental(31_500))
		snapshot(61_000)
		emitRef!(incremental(61_500))
		emitRef!(incremental(62_000))
		expect(posted).toEqual([])

		await recorder.drain()
		expect(posted.map((chunk) => chunk.meta)).toEqual([
			{ sessionId: "session-1", chunkSeq: 1, isCheckpoint: true, eventCount: 3, durationMs: 500 },
			{ sessionId: "session-1", chunkSeq: 1, isCheckpoint: true, eventCount: 4, durationMs: 1_000 },
		])
		const first = JSON.parse(Arr.getUnsafe(posted, 0).body) as Array<{
			timestamp: number
			data: { href?: string }
		}>
		expect(first[0]?.timestamp).toBe(31_000)
		expect(first[0]?.data.href).toBe("https://app.example/?token=REDACTED")

		await recorder.drain()
		expect(posted).toHaveLength(2)
	})

	it("waits for the page to be shown, unless the buffer has nothing to play back", () => {
		vi.useFakeTimers()
		vi.stubGlobal("document", { visibilityState: "hidden" })
		takeFullSnapshot.mockClear()
		const recorder = startBufferedRecording(CONFIG, "session-1")
		snapshot(1_000)
		emitRef!(incremental(1_500))
		vi.advanceTimersByTime(30_000)
		expect(takeFullSnapshot).not.toHaveBeenCalled()
		recorder.stop()

		// Nothing buffered yet (or the size cap emptied it): a snapshot is due even while hidden.
		const empty = startBufferedRecording(CONFIG, "session-1")
		emitRef!(incremental(2_000))
		vi.advanceTimersByTime(30_000)
		expect(takeFullSnapshot).toHaveBeenCalledWith(true)
		empty.stop()
		vi.unstubAllGlobals()
		vi.useRealTimers()
	})
})

describe("rrweb's own failures", () => {
	it("are reported as a recording failure", () => {
		startRecording(CONFIG, "session-1").stop()
		const handler = recordOptions?.errorHandler
		vi.mocked(warnDropped).mockClear()
		const failure = new TypeError("observer failed")

		expect(typeof handler === "function" && handler(failure)).toBe(true)
		expect(warnDropped).toHaveBeenCalledWith("replay recording", failure)
	})
})

describe("canvas capture", () => {
	it("is off by default and samples frames at canvasFps when asked", () => {
		startRecording(CONFIG, "session-1").stop()
		expect(recordOptions?.recordCanvas).toBeUndefined()
		startBufferedRecording({ ...CONFIG, canvasFps: 2 }, "session-1").stop()
		expect(recordOptions).toMatchObject({ recordCanvas: true, sampling: { canvas: 2 } })
		startRecording({ ...CONFIG, canvasFps: 2, maskAllText: true }, "session-1").stop()
		expect(recordOptions?.recordCanvas).toBeUndefined()
	})
})

const session = await import("../session/session")
const replayState = await import("../session/replay-session-state")

describe("startRecording stream integrity", () => {
	const types = (chunk: PostedChunk | undefined) =>
		(JSON.parse(chunk?.body ?? "[]") as Array<{ type: number }>).map((event) => event.type)

	beforeEach(() => {
		posted.length = 0
		outcomes.length = 0
		stopFn.mockClear()
		takeFullSnapshot.mockReset()
		vi.mocked(session.markActivity).mockClear()
		vi.mocked(replayState.markReplayHalted).mockClear()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
		vi.mocked(postSessionBlob).mockReset()
		vi.mocked(session.markActivity).mockReset()
		vi.mocked(replayState.isReplayHalted).mockReturnValue(false)
	})

	it.each(["failed", "rejected"] as const)(
		"re-snapshots after a %s chunk and keeps nothing that depends on it",
		async (outcome) => {
			const recorder = startRecording(CONFIG, "session-1")
			takeFullSnapshot.mockImplementation(() => snapshot(DateTime.nowUnsafe().epochMilliseconds))
			snapshot(1_000)
			outcomes.push(outcome)
			await recorder.flush()
			const lostAt = posted.length
			// Emitted after the loss: these patch nodes the player never got.
			emitRef!(incremental(3_000))
			// The recovery snapshot waits out the backoff, never less than the ten-second floor.
			await vi.advanceTimersByTimeAsync(0)
			expect(takeFullSnapshot).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(10_000)
			expect(takeFullSnapshot).toHaveBeenCalledTimes(1)
			emitRef!(incremental(4_000))
			await recorder.flush()
			// What reaches ingest after the loss starts at the fresh snapshot.
			expect(posted.slice(lostAt).flatMap((chunk) => types(chunk))).toEqual([
				META,
				FULL_SNAPSHOT,
				INCREMENTAL,
			])
			recorder.stop()
		},
	)

	it("drops a batch past the in-flight ceiling instead of holding it, and re-snapshots", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const recorder = startRecording(CONFIG, "session-1")
		const answers: Array<() => void> = []
		vi.mocked(postSessionBlob).mockImplementation(
			async (_config: unknown, meta: PostedChunk["meta"], bytes: Uint8Array) => {
				posted.push({ meta, body: new TextDecoder().decode(bytes), keepalive: false })
				return new Promise((resolve) => answers.push(() => resolve("accepted")))
			},
		)
		try {
			snapshot(1_000)
			for (let i = 0; i < 30; i++) {
				emitRef!(incremental(2_000 + i, "x".repeat(100 * 1024)))
				await vi.advanceTimersByTimeAsync(0)
			}
			// A slow network: about 2 MiB went out and everything past it was dropped.
			const inflight = posted.reduce((sum, chunk) => sum + chunk.body.length, 0)
			expect(inflight).toBeLessThanOrEqual(2 * 1024 * 1024)
			expect(posted.length).toBeLessThan(30)
			expect(takeFullSnapshot).not.toHaveBeenCalled()
			for (const answer of answers) answer()
			await vi.advanceTimersByTimeAsync(10_000)
			expect(takeFullSnapshot).toHaveBeenCalled()
		} finally {
			vi.mocked(postSessionBlob).mockImplementation(
				async (
					_config: unknown,
					meta: PostedChunk["meta"],
					bytes: Uint8Array,
					keepalive?: boolean,
				) => {
					posted.push({
						meta,
						body: new TextDecoder().decode(bytes),
						keepalive: keepalive ?? false,
					})
					return outcomes.shift() ?? "accepted"
				},
			)
			warn.mockRestore()
			recorder.stop()
		}
	})

	const delayFirstUpload = () => {
		let finish = () => {}
		vi.mocked(postSessionBlob).mockImplementationOnce(
			() => new Promise((resolve) => (finish = () => resolve("accepted"))),
		)
		return () => finish()
	}

	it.each([
		{ priorKeepalive: false, buffered: false },
		{ priorKeepalive: false, buffered: true },
		{ priorKeepalive: true, buffered: false },
		{ priorKeepalive: true, buffered: true },
	])(
		"final keepalive joins an upload with priorKeepalive=$priorKeepalive and buffered=$buffered",
		async ({ priorKeepalive, buffered }) => {
			const recorder = startRecording(CONFIG, "session-1")
			const finish = delayFirstUpload()
			snapshot(1_000)
			const pending = recorder.flush(priorKeepalive)
			await vi.advanceTimersByTimeAsync(0)
			if (buffered) emitRef!(incremental(2_000))
			const settled = vi.fn()
			const finished = recorder.flushAndStop(true)
			void finished.then(settled)
			expect(recorder.flushAndStop(true)).toBe(finished)
			expect(stopFn).toHaveBeenCalledTimes(1)
			// A page going away must issue its last POST before the first await.
			expect(posted).toHaveLength(buffered ? 1 : 0)
			if (buffered) expect(posted[0]?.keepalive).toBe(true)
			await vi.advanceTimersByTimeAsync(0)
			expect(settled).not.toHaveBeenCalled()
			finish()
			await Promise.all([pending, finished])
			expect(settled).toHaveBeenCalledTimes(1)
		},
	)

	it.each([false, true])("joins an upload after a session halt, priorKeepalive=%s", async (keepalive) => {
		const recorder = startRecording(CONFIG, "session-1")
		const finish = delayFirstUpload()
		snapshot(1_000)
		const pending = recorder.flush(keepalive)
		await vi.advanceTimersByTimeAsync(0)
		emitRef!(incremental(2_000))
		outcomes.push("exhausted")
		await recorder.flush(true)
		expect(stopFn).toHaveBeenCalledTimes(1)
		const settled = vi.fn()
		const finalized = recorder.flushAndStop(true)
		void finalized.then(settled)
		await vi.advanceTimersByTimeAsync(0)
		expect(settled).not.toHaveBeenCalled()
		finish()
		await Promise.all([pending, finalized])
		expect(settled).toHaveBeenCalledTimes(1)
		expect(stopFn).toHaveBeenCalledTimes(1)
		expect(posted).toHaveLength(1)
	})

	it("sends the latest large checkpoint on pagehide while an ordinary upload is pending", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		const finish = delayFirstUpload()
		snapshot(1_000)
		const pending = recorder.flush()
		await vi.advanceTimersByTimeAsync(0)
		largeSnapshot(2_000, 3)
		emitRef!(incremental(2_100))
		largeSnapshot(3_000, 3)
		await vi.advanceTimersByTimeAsync(30_000)
		expect(posted).toEqual([])
		const stopped = recorder.flushAndStop(true)
		await vi.advanceTimersByTimeAsync(0)
		expect(posted).toHaveLength(1)
		expect(posted[0]?.keepalive).toBe(true)
		expect(posted[0]?.body).toContain('"timestamp":3000')
		expect(types(posted[0])).toEqual([META, FULL_SNAPSHOT])
		finish()
		await Promise.all([pending, stopped])
		expect(posted).toHaveLength(1)
	})

	it("holds a second large checkout across repeated hides but still sends it on teardown", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		const finish = delayFirstUpload()
		largeSnapshot(1_000, 3)
		const pending = recorder.flush(true)
		await vi.advanceTimersByTimeAsync(0)
		largeSnapshot(2_000, 3)
		await recorder.flush(true)
		await recorder.flush()
		expect(posted).toEqual([])
		const stopped = recorder.flushAndStop(true)
		await vi.advanceTimersByTimeAsync(0)
		expect(posted).toHaveLength(1)
		expect(posted[0]?.body).toContain('"timestamp":2000')
		finish()
		await Promise.all([pending, stopped])
	})

	it("detaches immediately but drains the final events behind an in-flight upload", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		const finish = delayFirstUpload()
		snapshot(1_000)
		const pending = recorder.flush()
		await vi.advanceTimersByTimeAsync(0)
		emitRef!(incremental(2_000))
		const finished = recorder.flushAndStop(false)
		const joined = recorder.flushAndStop(false)
		expect(stopFn).toHaveBeenCalledTimes(1)
		emitRef!(incremental(3_000))
		expect(posted).toEqual([])
		finish()
		await Promise.all([pending, finished])
		expect(joined).toBe(finished)
		expect(posted).toHaveLength(1)
		expect(types(posted[0])).toEqual([INCREMENTAL])
		expect(posted[0]?.body).toContain('"timestamp":2000')
		expect(stopFn).toHaveBeenCalledTimes(1)
	})

	it("discards a queued final flush if consent changed while waiting", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		const finish = delayFirstUpload()
		snapshot(1_000)
		void recorder.flush()
		await vi.advanceTimersByTimeAsync(0)
		emitRef!(incremental(2_000))
		const finished = recorder.flushAndStop(false)
		await vi.advanceTimersByTimeAsync(1)
		const revokedAt = DateTime.nowUnsafe().epochMilliseconds
		vi.stubGlobal("localStorage", { getItem: () => String(revokedAt) })
		await vi.advanceTimersByTimeAsync(1)
		finish()
		await finished
		expect(posted).toEqual([])
	})

	it("observes budget exhaustion from a buffered drain in an already running recorder", async () => {
		const buffered = startBufferedRecording(CONFIG, "session-1")
		snapshot(1_000)
		outcomes.push("exhausted")
		const drained = buffered.drain()
		buffered.stop()
		const recorder = startRecording(CONFIG, "session-1")
		snapshot(2_000)
		await drained
		expect(replayState.markReplayHalted).toHaveBeenCalledWith("session-1")
		vi.mocked(replayState.isReplayHalted).mockReturnValue(true)
		await recorder.flush(true)
		expect(posted).toHaveLength(1)
		expect(stopFn).toHaveBeenCalledTimes(2)
	})

	it("checks the session limit again if the budget ran out during compression", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		let finish = () => {}
		vi.mocked(gzip).mockImplementationOnce(
			(bytes) => new Promise((resolve) => (finish = () => resolve(bytes))),
		)
		snapshot(1_000)
		const pending = recorder.flush()
		vi.mocked(replayState.isReplayHalted).mockReturnValue(true)
		finish()
		await pending
		expect(posted).toEqual([])
		expect(stopFn).toHaveBeenCalledTimes(1)
	})

	it("persists budget exhaustion even when the recorder stopped before the answer", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		snapshot(1_000)
		outcomes.push("exhausted")
		const sent = recorder.flush(true)
		recorder.stop()
		await sent
		expect(replayState.markReplayHalted).toHaveBeenCalledWith("session-1")
		expect(stopFn).toHaveBeenCalledTimes(1)
	})

	it("recovers from a rejected large keepalive at the next smaller checkout", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		largeSnapshot(1_000, 3)
		outcomes.push("rejected")
		await recorder.flush(true)
		await vi.advanceTimersByTimeAsync(30_000)
		expect(replayState.markReplayHalted).not.toHaveBeenCalled()
		expect(takeFullSnapshot).not.toHaveBeenCalled()
		expect(posted).toHaveLength(1)
		snapshot(2_000)
		await recorder.flushAndStop(false)
		expect(posted).toHaveLength(2)
		expect(posted[1]?.body).toContain('"timestamp":2000')
		expect(posted[1]?.keepalive).toBe(false)
	})

	it("waits for a smaller checkout after repeated local upload-limit misses", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const recorder = startRecording(CONFIG, "session-1")
		try {
			for (let i = 1; i <= 4; i++) {
				largeSnapshot(i * 1_000, 3)
				emitRef!(incremental(i * 1_000 + 1))
				await vi.advanceTimersByTimeAsync(30_000)
			}
			expect(posted).toEqual([])
			expect(takeFullSnapshot).not.toHaveBeenCalled()
			expect(replayState.markReplayHalted).not.toHaveBeenCalled()
			expect(stopFn).not.toHaveBeenCalled()
			snapshot(5_000)
			emitRef!(incremental(6_000))
			await recorder.flush()
			expect(posted).toHaveLength(1)
			expect(types(posted[0])).toEqual([META, FULL_SNAPSHOT, INCREMENTAL])
			expect(posted[0]?.body).toContain('"timestamp":5000')
		} finally {
			recorder.stop()
			warn.mockRestore()
		}
	})

	it("cancels a scheduled recovery when a natural checkout is too large", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const recorder = startRecording(CONFIG, "session-1")
		try {
			outcomes.push("failed")
			snapshot(1_000)
			await recorder.flush()
			largeSnapshot(2_000, 3)
			await vi.advanceTimersByTimeAsync(30_000)
			expect(takeFullSnapshot).not.toHaveBeenCalled()
			expect(posted).toHaveLength(1)
			snapshot(3_000)
			await recorder.flush()
			expect(posted).toHaveLength(2)
		} finally {
			recorder.stop()
			warn.mockRestore()
		}
	})

	it("stops after three snapshots exceed the hard buffer cap", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const recorder = startRecording(CONFIG, "session-1")
		try {
			largeSnapshot(1_000, 5)
			largeSnapshot(2_000, 5)
			expect(stopFn).not.toHaveBeenCalled()
			largeSnapshot(3_000, 5)
			expect(stopFn).toHaveBeenCalledTimes(1)
			expect(replayState.markReplayHalted).toHaveBeenCalledWith("session-1")
			expect(
				warn.mock.calls.filter(([message]) => String(message).includes("DOM snapshot")),
			).toHaveLength(1)
			expect(takeFullSnapshot).not.toHaveBeenCalled()
			snapshot(4_000)
			await recorder.flush()
			expect(posted).toEqual([])
		} finally {
			recorder.stop()
			warn.mockRestore()
		}
	})

	it("keeps an exhausted ingest budget terminal even after the DOM shrinks", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		outcomes.push("exhausted")
		snapshot(1_000)
		await recorder.flush()
		snapshot(2_000)
		await recorder.flush()
		expect(posted).toHaveLength(1)
		expect(stopFn).toHaveBeenCalledTimes(1)
		expect(replayState.markReplayHalted).toHaveBeenCalledWith("session-1")
		expect(takeFullSnapshot).not.toHaveBeenCalled()
	})

	it("does not post a chunk whose compression outlived a consent revoke", async () => {
		const recorder = startRecording(CONFIG, "session-1")
		let finish = () => {}
		vi.mocked(gzip).mockImplementationOnce(
			(bytes) => new Promise((resolve) => (finish = () => resolve(bytes))),
		)
		snapshot(1_000)
		void recorder.flush()
		await vi.advanceTimersByTimeAsync(1)
		const revokedAt = DateTime.nowUnsafe().epochMilliseconds
		vi.stubGlobal("localStorage", { getItem: () => String(revokedAt) })
		finish()
		await vi.advanceTimersByTimeAsync(0)
		expect(posted).toEqual([])
		recorder.stop()
	})
})
