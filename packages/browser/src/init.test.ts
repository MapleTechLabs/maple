// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import {
	clearSessionSink,
	configurePrivacy,
	resetConsentForTests,
	scrubUrl,
	setConsent,
	track,
} from "@maple/browser-session"
import { afterEach, describe, expect, it, vi } from "vitest"

const tracing = vi.hoisted(() => ({ setup: vi.fn(), shutdown: vi.fn(async () => {}) }))
vi.mock("./tracing", () => ({
	setupTracing: (...args: unknown[]) => {
		tracing.setup(...args)
		return tracing.shutdown
	},
	liveMapleTracer: () => undefined,
}))

// Stands in for the lazily imported rrweb chunk: the point under test is that
// `init` reaches it only through `import()`, not that rrweb records here.
const replay = vi.hoisted(() => ({ start: vi.fn(), shutdown: vi.fn(async () => {}) }))
vi.mock("@maple/browser-session/replay", () => ({
	startReplaySession: (options: unknown) => {
		replay.start(options)
		return { sessionId: "replay-session", shutdown: replay.shutdown }
	},
}))

import { getActiveSink, resetSinkForTests } from "../../browser-session/src/events/events-sink"

import { init } from "./init"
import * as offline from "./offline"

class MemoryStorage {
	private readonly values = new Map<string, string>()
	getItem(key: string): string | null {
		return this.values.get(key) ?? null
	}
	setItem(key: string, value: string): void {
		this.values.set(key, value)
	}
	removeItem(key: string): void {
		this.values.delete(key)
	}
}

afterEach(() => {
	setConsent(false)
	resetConsentForTests()
	resetSinkForTests()
	clearSessionSink()
	tracing.setup.mockClear()
	tracing.shutdown.mockClear()
	replay.start.mockClear()
	replay.shutdown.mockClear()
	vi.unstubAllGlobals()
})

const stubBrowser = (): void => {
	vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }))
	vi.stubGlobal("window", {
		sessionStorage: new MemoryStorage(),
		localStorage: new MemoryStorage(),
		location: { href: "https://app.example.com/", host: "app.example.com" },
	})
}

describe("lazy replay chunk", () => {
	it("never attaches a recorder when consent is revoked before the chunk lands", async () => {
		setConsent(true)
		stubBrowser()
		const handle = init({
			ingestKey: "public-key",
			serviceName: "test-web",
			endpoint: "https://collector.test",
			tracing: { enabled: false },
			replay: { enabled: true, sampleRate: 1 },
			privacy: { requireConsent: true },
		})
		// What the previous page's recorder left for this one to send.
		window.sessionStorage.setItem("maple.replay.pending", "{}")
		setConsent(false)
		expect(window.sessionStorage.getItem("maple.replay.pending")).toBeNull()

		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(replay.start).not.toHaveBeenCalled()

		// A later grant still records — the revoke poisoned that one chunk's
		// callback, not the sampling decision.
		setConsent(true)
		await vi.waitFor(() => expect(replay.start).toHaveBeenCalledTimes(1))
		await handle.shutdown()
	})
})

describe("sanitizeUrl at shutdown", () => {
	const config = (sanitizeUrl: (url: string) => string) => ({
		ingestKey: "test",
		serviceName: "web",
		endpoint: "https://collector.test",
		tracing: { enabled: false },
		replay: { enabled: false },
		privacy: { sanitizeUrl },
	})

	it("covers the final flush, and is removed after it even when the flush fails", async () => {
		stubBrowser()
		const urls: unknown[] = []
		vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
			if (url.endsWith("/v1/sessionEvents") && typeof request.body === "string")
				for (const line of request.body.trim().split("\n")) urls.push(JSON.parse(line).url)
			throw new TypeError("Failed to fetch")
		})
		const handle = init(config((url) => url.replace("/member/123", "/member/:id")))
		getActiveSink()?.emit({ type: "click", url: "https://app.example.com/member/123" })
		await handle.shutdown()

		expect(urls).toContain("https://app.example.com/member/:id")
		expect(urls).not.toContain("https://app.example.com/member/123")
		expect(scrubUrl("/member/123")).toBe("/member/123")
	})

	it("stays on for a handle started with the same function while the old one flushes", async () => {
		stubBrowser()
		const sanitizeUrl = (url: string) => url.replace("/member/123", "/member/:id")
		const first = init(config(sanitizeUrl))
		const stopping = first.shutdown()
		const second = init(config(sanitizeUrl))
		await stopping
		expect(scrubUrl("/member/123")).toBe("/member/:id")
		await second.shutdown()
		expect(scrubUrl("/member/123")).toBe("/member/123")
	})
})

describe("browser consent lifecycle", () => {
	it("keeps a failed shutdown local to the old handle when cleanup starts a new one", async () => {
		stubBrowser()
		const config = {
			ingestKey: "test",
			serviceName: "web",
			endpoint: "https://collector.test",
			tracing: { enabled: false },
			replay: { enabled: false },
			privacy: { requireConsent: true },
		}
		const first = init(config)
		const failure = new Error("failed to detach the span stash")
		let next: ReturnType<typeof init> | undefined
		const detach = vi.spyOn(offline, "attachSpanStash").mockImplementationOnce(() => {
			setConsent(true)
			next = init(config)
			throw failure
		})
		try {
			const shutdown = first.shutdown()
			await expect(shutdown).rejects.toBe(failure)
			expect(first.shutdown()).toBe(shutdown)
			expect(next).toBeDefined()
			await vi.waitFor(() => expect(next!.sessionId).not.toBe(""))
		} finally {
			detach.mockRestore()
			await next?.shutdown()
		}
	})

	it("finishes shutdown and restarts after the host refuses to detach an error listener", async () => {
		stubBrowser()
		const target = new EventTarget()
		vi.stubGlobal("window", Object.assign(target, window))
		const config = {
			ingestKey: "test",
			serviceName: "web",
			endpoint: "https://collector.test",
			tracing: { enabled: true },
			replay: { enabled: false },
		}
		const first = init(config)
		expect(first.sessionId).not.toBe("")
		const remove = target.removeEventListener.bind(target)
		let refused = false
		target.removeEventListener = (type, listener, options) => {
			if (type === "error" && !refused) {
				refused = true
				throw new Error("host detach failed")
			}
			remove(type, listener, options)
		}
		await first.shutdown()
		expect(refused).toBe(true)
		expect(tracing.shutdown).toHaveBeenCalledTimes(1)
		const second = init(config)
		expect(second.sessionId).not.toBe("")
		await second.shutdown()
		expect(tracing.shutdown).toHaveBeenCalledTimes(2)
	})

	it("joins an overlapping shutdown even from a synchronous teardown hook", async () => {
		stubBrowser()
		const handle = init({
			ingestKey: "test",
			serviceName: "web",
			endpoint: "https://collector.test",
			tracing: { enabled: true },
			replay: { enabled: false },
		})
		let release = () => {}
		let nested: Promise<void> | undefined
		tracing.shutdown.mockImplementationOnce(() => {
			nested = handle.shutdown()
			return new Promise<void>((resolve) => (release = resolve))
		})
		const first = handle.shutdown()
		const second = handle.shutdown()
		release()
		await first
		expect(tracing.shutdown).toHaveBeenCalledTimes(1)
		expect(nested).toBe(first)
		expect(second).toBe(first)
	})

	it("starts on grant, discards revoked buffers, and restarts with a new session", async () => {
		const posts: Array<{ url: string; body: string }> = []
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			posts.push({
				url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
				body: typeof init?.body === "string" ? init.body : "",
			})
			return new Response(null, { status: 200 })
		})
		vi.stubGlobal("window", {
			sessionStorage: new MemoryStorage(),
			localStorage: new MemoryStorage(),
			location: { href: "https://app.example.com/", host: "app.example.com" },
		})

		const handle = init({
			ingestKey: "public-key",
			serviceName: "test-web",
			endpoint: "https://collector.test",
			tracing: { enabled: true },
			replay: { enabled: false },
			privacy: { requireConsent: true },
		})
		expect(handle.sessionId).toBe("")
		expect(posts).toHaveLength(0)

		setConsent(true)
		await Promise.resolve()
		const firstSessionId = handle.sessionId
		expect(firstSessionId).not.toBe("")
		expect(tracing.setup).toHaveBeenCalledTimes(1)
		track("discard-me")

		setConsent(false)
		expect(handle.sessionId).toBe("")
		setConsent(true)
		await Promise.resolve()
		expect(handle.sessionId).not.toBe(firstSessionId)
		expect(tracing.setup).toHaveBeenCalledTimes(1)
		track("keep-me")
		await handle.shutdown()

		const eventBodies = posts
			.filter((post) => post.url.endsWith("/v1/sessionEvents"))
			.map((post) => post.body)
			.join("\n")
		expect(eventBodies).not.toContain("discard-me")
		expect(eventBodies).toContain("keep-me")
		expect(tracing.shutdown).toHaveBeenCalledTimes(1)
	})
})

describe("a consent gate turned on after init", () => {
	it("stops capture when another SDK copy requires consent, and resumes on grant", async () => {
		stubBrowser()
		const handle = init({
			ingestKey: "public-key",
			serviceName: "test-web",
			endpoint: "https://collector.test",
			tracing: { enabled: false },
			replay: { enabled: false },
		})
		expect(handle.sessionId).not.toBe("")
		// What the Effect SDK's init does with `privacy.requireConsent`.
		configurePrivacy({ requireConsent: true })
		expect(handle.sessionId).toBe("")
		setConsent(true)
		expect(handle.sessionId).not.toBe("")
		await handle.shutdown()
	})
})
