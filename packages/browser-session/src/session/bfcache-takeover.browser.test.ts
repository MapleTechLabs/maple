import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getActiveSink, resetSinkForTests, startEventSink } from "../events/events-sink"
import { startSessionLifecycle } from "./lifecycle"
import { getSession, peekSession } from "./session"

const CONFIG = {
	endpoint: "https://ingest.test",
	ingestKey: "k",
	sdk: "maple-test/0.0.0",
	maskAllInputs: false,
	maskAllText: false,
}

beforeEach(() => {
	resetSinkForTests()
	sessionStorage.clear()
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 202 })),
	)
})
afterEach(() => {
	getActiveSink()?.stop()
	vi.unstubAllGlobals()
})

const show = () => document.dispatchEvent(new Event("visibilitychange"))
const restore = () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))

it.each([
	{ order: "pageshow first", later: "later-page-1", steps: [restore, show] },
	{ order: "visible first", later: "later-page-2", steps: [show, restore] },
])("a restored page's view counts on the session a later page stored, $order", async ({ later, steps }) => {
	const first = getSession().id
	const lifecycle = startSessionLifecycle(
		{ serviceName: "web" },
		{ recorded: false, post: () => undefined },
	)
	startEventSink(CONFIG, first)
	window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
	const stored = sessionStorage.getItem("maple.session") ?? ""
	sessionStorage.setItem(
		"maple.session",
		JSON.stringify({ ...JSON.parse(stored), id: later, pageViews: 1 }),
	)

	for (const step of steps) step()

	expect(lifecycle?.sessionId).toBe(later)
	expect(getActiveSink()?.sessionId).toBe(later)
	expect(getActiveSink()?.getPageViews()).toBe(1)
	expect(peekSession()).toMatchObject({ id: later, pageViews: 2 })
	await lifecycle?.shutdown()
})
