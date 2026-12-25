// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import { afterEach, describe, expect, it, vi } from "vitest"

const calls: string[] = []
vi.mock("../replay/record", () => ({
	startRecording: () => {
		calls.push("stream")
		return {
			stop: () => calls.push("stream.stop"),
			flush: async (keepalive?: boolean) => {
				calls.push(`stream.flush:${keepalive === true}`)
			},
			flushAndStop: async (keepalive: boolean) => {
				calls.push(`stream.flush:${keepalive}`, "stream.stop")
			},
			getClickCount: () => 0,
		}
	},
	startBufferedRecording: () => {
		calls.push("buffer")
		return {
			drain: async () => {
				calls.push("buffer.drain")
			},
			stop: () => calls.push("buffer.stop"),
			getClickCount: () => 2,
		}
	},
}))
const captureConfigs: Array<import("../platform/transport").IngestConfig> = []
vi.mock("../replay/events", () => ({
	startEventCapture: (config: import("../platform/transport").IngestConfig) => {
		calls.push("events")
		captureConfigs.push(config)
		return { flush: async () => {}, stop: () => {} }
	},
}))
const rows: Array<Record<string, unknown>> = []
vi.mock("../platform/transport", async (importOriginal) => ({
	...(await importOriginal<typeof import("../platform/transport")>()),
	postSessionMeta: async (_config: unknown, row: Record<string, unknown>) => {
		rows.push(row)
	},
}))

const { startReplaySession } = await import("./replay-session")
const { claimReplayMode, getSession, resetSessionStorageStateForTests } = await import("./session")

const resourceAttribute = (row: Record<string, unknown> | undefined, key: string): string | undefined => {
	const attributes = row?.resource_attributes
	if (typeof attributes !== "object" || attributes === null) return undefined
	const value = Object.entries(attributes).find(([name]) => name === key)?.[1]
	return typeof value === "string" ? value : undefined
}
const recorded = (row: Record<string, unknown> | undefined) =>
	resourceAttribute(row, "maple.session.recorded")
const trigger = (row: Record<string, unknown> | undefined) =>
	resourceAttribute(row, "maple.session.replay_trigger")

afterEach(() => {
	calls.length = 0
	captureConfigs.length = 0
	rows.length = 0
	sessionStorage.clear()
	// A cleared sessionStorage alone is a host app's logout, which keeps the session.
	resetSessionStorageStateForTests()
})

describe("startReplaySession in buffer mode", () => {
	it("buffers until triggered, then drains, streams, and re-announces the session as recorded", async () => {
		getSession()
		const handle = startReplaySession({
			endpoint: "https://ingest.test",
			sdk: "maple-test/0.0.0",
			serviceName: "web",
			maskAllInputs: true,
			maskAllText: false,
			mode: "buffer",
		})
		expect(calls).toEqual(["buffer"])
		expect(recorded(rows.at(-1))).toBe("false")

		await handle?.trigger()
		expect(calls).toEqual(["buffer", "buffer.drain", "buffer.stop", "stream", "events"])
		expect(recorded(rows.at(-1))).toBe("true")
		expect(trigger(rows.at(-1))).toBe("error")
		// The next load of this session records from the start.
		expect(claimReplayMode(0, 0)).toBe("record")

		await handle?.trigger()
		expect(calls.filter((call) => call === "stream")).toHaveLength(1)
		await handle?.shutdown()
	})

	it("keeps recording a session whose error came on a later page, once it takes it over", async () => {
		const first = getSession().id
		const handle = startReplaySession({
			endpoint: "https://ingest.test",
			sdk: "maple-test/0.0.0",
			serviceName: "web",
			maskAllInputs: true,
			maskAllText: false,
			mode: "buffer",
		})
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
		const stored = JSON.parse(sessionStorage.getItem("maple.session") ?? "{}")
		expect(stored.id).toBe(first)
		sessionStorage.setItem(
			"maple.session",
			JSON.stringify({ ...stored, id: "later-page", replaySampled: true, replayTrigger: "error" }),
		)
		calls.length = 0

		document.dispatchEvent(new Event("visibilitychange"))
		expect(calls).toEqual(["stream", "events"])
		expect(handle?.sessionId).toBe("later-page")
		expect(recorded(rows.at(-1))).toBe("true")
		await handle?.shutdown()
	})

	it.each([
		{ stored: "buffer", replayBuffered: true, started: ["buffer"], streams: 1 },
		{ stored: "off", replayBuffered: false, started: [], streams: 0 },
	])(
		"a recording page that takes over a session stored as $stored keeps to that",
		async ({ stored: mode, replayBuffered, started, streams }) => {
			getSession()
			const handle = startReplaySession({
				endpoint: "https://ingest.test",
				sdk: "maple-test/0.0.0",
				serviceName: "web",
				maskAllInputs: true,
				maskAllText: false,
			})
			window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
			const stored = JSON.parse(sessionStorage.getItem("maple.session") ?? "{}")
			sessionStorage.setItem(
				"maple.session",
				JSON.stringify({ ...stored, id: `later-${mode}`, replaySampled: false, replayBuffered }),
			)
			calls.length = 0

			document.dispatchEvent(new Event("visibilitychange"))
			expect(calls).toEqual(started)
			expect(handle?.sessionId).toBe(`later-${mode}`)
			expect(recorded(rows.at(-1))).toBe("false")

			await handle?.trigger()
			expect(calls.filter((call) => call === "stream")).toHaveLength(streams)
			await handle?.shutdown()
		},
	)

	it("records from the start in record mode, where trigger does nothing", async () => {
		getSession()
		const handle = startReplaySession({
			endpoint: "https://ingest.test",
			sdk: "maple-test/0.0.0",
			serviceName: "web",
			maskAllInputs: true,
			maskAllText: false,
		})
		await handle?.trigger()
		expect(calls).toEqual(["stream", "events"])
		expect(recorded(rows.at(-1))).toBe("true")
		expect(trigger(rows.at(-1))).toBeUndefined()
		await handle?.shutdown()
	})
})

describe("startReplaySession session errors", () => {
	it("starts its event capture with the SDK's noise filter, so a rotated session skips noise too", async () => {
		getSession()
		const notice = "ResizeObserver loop completed with undelivered notifications."
		const handle = startReplaySession({
			endpoint: "https://ingest.test",
			sdk: "maple-test/0.0.0",
			serviceName: "web",
			maskAllInputs: true,
			maskAllText: false,
			isErrorNoise: (error) => error === notice,
		})
		const filter = captureConfigs[0]?.isErrorNoise
		expect(filter?.(notice, "window.onerror")).toBe(true)
		expect(filter?.("boom", "window.onerror")).toBe(false)
		await handle?.shutdown()
	})
})

describe("startReplaySession across tab switches", () => {
	const setVisibility = (state: "visible" | "hidden"): void => {
		Object.defineProperty(document, "visibilityState", { value: state, configurable: true })
		document.dispatchEvent(new Event("visibilitychange"))
	}
	afterEach(() => {
		Reflect.deleteProperty(document, "visibilityState")
	})

	it("flushes on hide and keeps the same recorder when shown again, with no new snapshot", async () => {
		getSession()
		const handle = startReplaySession({
			endpoint: "https://ingest.test",
			sdk: "maple-test/0.0.0",
			serviceName: "web",
			maskAllInputs: true,
			maskAllText: false,
		})
		setVisibility("hidden")
		setVisibility("visible")
		setVisibility("hidden")
		setVisibility("visible")
		expect(calls).toEqual(["stream", "events", "stream.flush:true", "stream.flush:true"])
		expect(rows.map((row) => row.status)).toEqual(["active", "ended", "active", "ended", "active"])
		await handle?.shutdown()
		expect(calls.at(-1)).toBe("stream.stop")
	})
})
