import { describe, it } from "@effect/vitest"
import { getActiveSink } from "@maple/browser-session"
import { Duration, Effect, Number as Num, Option, Array as Arr, String as Str } from "effect"
import { afterEach, beforeEach, expect, vi } from "vitest"
import { nowMillis } from "../shared/time.js"
import { make as makeTelemetry } from "./flushable.js"
import { resetStandaloneSessionForTests } from "./standalone-session.js"
import { identify } from "./user.js"

// Sessions-UI emission for the standalone Effect client: `make()` must post
// `/v1/sessionReplays/meta` rows (active on setup, ended with observed trace
// ids on tab-hide) when no `@maple-dev/browser` sink is on the page.

interface MetaRowView {
	readonly session_id: string
	readonly status: string
	readonly version: number
	readonly service_name: string
	readonly url_initial: string
	readonly user_id: string
	readonly click_count: number
	readonly error_count: number
	readonly trace_ids: ReadonlyArray<string>
	readonly resource_attributes: Record<string, string>
}

interface MetaPost {
	readonly url: string
	readonly row: MetaRowView
	readonly keepalive: boolean | undefined
	readonly authorization: string | null
}

const setupFetch = () => {
	const metaPosts: Array<MetaPost> = []
	const original = globalThis.fetch
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		if (Str.includes("/v1/sessionReplays/meta")(url) && typeof init?.body === "string") {
			metaPosts.push({
				url,
				row: JSON.parse(Str.trim(init.body)),
				keepalive: init?.keepalive,
				authorization: new Headers(init.headers).get("authorization"),
			})
		}
		return new Response(null, { status: 200 })
	}
	return { metaPosts, restore: () => void (globalThis.fetch = original) }
}

const stubBrowser = () => {
	const store = new Map<string, string>()
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), {
			sessionStorage: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => void store.set(k, v),
			},
			location: { href: "https://app.example.com/dashboard" },
		}),
	)
	vi.stubGlobal("document", Object.assign(new EventTarget(), { cookie: "", visibilityState: "visible" }))
	return store
}

const baseConfig = {
	serviceName: "unit-test",
	endpoint: "https://collector.test",
	ingestKey: "secret",
	environment: "test",
	serviceVersion: "63c0c0321644dce742e92dfd09fb96e907649bc4",
	autoFlushInterval: false as const,
	flushOnUnload: false as const,
	replay: { enabled: false },
}

describe("standalone session emission (client)", () => {
	let restore: () => void
	const clients: Array<ReturnType<typeof makeTelemetry>> = []
	const make = (config: Parameters<typeof makeTelemetry>[0]) => {
		const client = makeTelemetry(config)
		clients.push(client)
		return client
	}

	beforeEach(() => {
		resetStandaloneSessionForTests()
	})

	afterEach(async () => {
		await Promise.all(Arr.map(clients.splice(0), (client) => client.dispose()))
		resetStandaloneSessionForTests()
		identify(undefined)
		restore?.()
		vi.unstubAllGlobals()
	})

	it("posts an active session row on make() with the stored session id", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		const store = stubBrowser()

		make(baseConfig)

		// postSessionMetaRow is fire-and-forget; let the microtask run.
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(metaPosts.length).toBe(1)
		const row = Arr.getUnsafe(metaPosts, 0).row
		const stored = JSON.parse(store.get("maple.session")!)
		expect(row.session_id).toBe(stored.id)
		expect(row.status).toBe("active")
		expect(row.version).toBe(1)
		expect(row.service_name).toBe("unit-test")
		expect(row.url_initial).toBe("https://app.example.com/dashboard")
		expect(row.resource_attributes["deployment.environment"]).toBe("test")
		expect(row.resource_attributes["vcs.ref.head.revision"]).toBe(
			"63c0c0321644dce742e92dfd09fb96e907649bc4",
		)
		// This path posts metadata only — no rrweb chunks follow it. The marker is
		// what lets the Sessions UI say "not recorded" instead of rendering a
		// player over nothing.
		expect(row.resource_attributes["maple.session.recorded"]).toBe("false")
	})

	it("normalizes cleared identity to an anonymous session row", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		stubBrowser()
		identify("user_to_clear")
		identify(undefined)

		make(baseConfig)

		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(Arr.getUnsafe(metaPosts, 0).row.user_id).toBe("")
	})

	it("keeps persisted click/error totals and adds live capture deltas", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		const store = stubBrowser()
		store.set(
			"maple.session",
			JSON.stringify({
				id: "persisted-session",
				startedAt: nowMillis(),
				lastActivityAt: nowMillis(),
				chunkSeq: 0,
				metaVersion: 0,
				visitorIsNew: false,
				clickCount: 7,
				errorCount: 3,
				pageViews: 2,
			}),
		)

		const telemetry = make(baseConfig)
		await new Promise((resolve) => setTimeout(resolve, 0))
		const active = Option.getOrThrow(
			Arr.findFirst(metaPosts, (post) => post.row.session_id === "persisted-session"),
		)
		expect(active.row.click_count).toBe(7)
		expect(active.row.error_count).toBe(3)

		getActiveSink()?.emit({ type: "click" })
		getActiveSink()?.emit({ type: "error", message: "boom" })
		await telemetry.dispose()
		await new Promise((resolve) => setTimeout(resolve, 0))

		const ended = Arr.filter(metaPosts, (post) => post.row.status === "ended").at(-1)!
		expect(ended.row.click_count).toBe(8)
		expect(ended.row.error_count).toBe(4)
	})

	// Two client runtimes overlap on a page whenever a runtime is rebuilt before
	// the outgoing one's async release finishes — React StrictMode double-mounts
	// and HMR remounts both do it. The metadata session is a page-level
	// singleton, so both runtimes end up holding it: tearing the first one down
	// must not end the session the second is still using.
	it("keeps the session alive while a second client runtime still holds it", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		stubBrowser()

		const first = make(baseConfig)
		const second = make(baseConfig)
		await new Promise((resolve) => setTimeout(resolve, 0))
		// One shared session, not one per runtime.
		expect(Arr.filter(metaPosts, (post) => post.row.status === "active").length).toBe(1)

		await first.dispose()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(Arr.filter(metaPosts, (post) => post.row.status === "ended").length).toBe(0)

		await second.dispose()
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(Arr.filter(metaPosts, (post) => post.row.status === "ended").length).toBe(1)
	})

	it("treats a repeated dispose of the same runtime as a no-op", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		stubBrowser()

		const telemetry = make(baseConfig)
		await new Promise((resolve) => setTimeout(resolve, 0))
		await telemetry.dispose()
		await telemetry.dispose()
		await new Promise((resolve) => setTimeout(resolve, 0))

		expect(Arr.filter(metaPosts, (post) => post.row.status === "ended").length).toBe(1)
	})

	it("posts nothing when the @maple-dev/browser sink owns the session", async () => {
		const { metaPosts, restore: rf } = setupFetch()
		const g = globalThis as Record<string, unknown>
		g.__MAPLE_BROWSER_SESSION__ = { sessionId: "sess-1", recordTraceId: () => {} }
		restore = () => {
			rf()
			delete g.__MAPLE_BROWSER_SESSION__
		}
		stubBrowser()

		make(baseConfig)

		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(metaPosts.length).toBe(0)
	})

	it("posts nothing during SSR", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r

		make(baseConfig) // node: no window

		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(metaPosts.length).toBe(0)
	})

	it("posts without Authorization when no ingest key is set, for a proxy to add", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		stubBrowser()

		make({ ...baseConfig, ingestKey: undefined })

		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(Arr.map(metaPosts, (post) => post.row.status)).toEqual(["active"])
		expect(Arr.getUnsafe(metaPosts, 0).authorization).toBeNull()
	})

	it("attaches observed trace ids to the ended row and rotates sessions", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		const store = stubBrowser()

		const telemetry = make(baseConfig)
		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await new Promise((resolve) => setTimeout(resolve, 0))

		const firstSession = JSON.parse(store.get("maple.session")!).id

		// Expire the session, then emit another span: the old session must get an
		// ended row carrying the first span's trace id, the new one an active row.
		const stale = JSON.parse(store.get("maple.session")!)
		store.set(
			"maple.session",
			JSON.stringify({
				...stale,
				lastActivityAt: Num.subtract(nowMillis(), Duration.toMillis(Duration.minutes(31))),
			}),
		)
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-2"), Effect.provide(telemetry.layer)),
		)
		await new Promise((resolve) => setTimeout(resolve, 0))

		const ended = Option.getOrThrow(Arr.findFirst(metaPosts, (p) => p.row.status === "ended"))
		expect(ended.row.session_id).toBe(firstSession)
		expect(ended.row.trace_ids.length).toBe(1)
		expect(ended.row.trace_ids[0]).toMatch(/^[0-9a-f]{32}$/i)

		const secondActive = Arr.filter(metaPosts, (p) => p.row.status === "active").at(-1)!
		expect(secondActive.row.session_id).not.toBe(firstSession)
		expect(secondActive.row.session_id).toBe(JSON.parse(store.get("maple.session")!).id)
	})

	it("keeps the first 200 trace ids so a busy session's ended row stays sendable", async () => {
		const { metaPosts, restore: r } = setupFetch()
		restore = r
		stubBrowser()

		const telemetry = make(baseConfig)
		await Effect.runPromise(
			Effect.forEach(Arr.range(1, 250), (i) => Effect.undefined.pipe(Effect.withSpan(`op-${i}`)), {
				discard: true,
			}).pipe(Effect.provide(telemetry.layer)),
		)
		await telemetry.dispose()

		const ended = Option.getOrThrow(Arr.findLast(metaPosts, (p) => p.row.status === "ended"))
		expect(ended.row.trace_ids.length).toBe(200)
	})
})
