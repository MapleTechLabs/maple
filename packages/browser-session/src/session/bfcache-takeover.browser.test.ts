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
	{ order: "pageshow first", later: "later-page-1", steps: [restore, show], recorded: false },
	{ order: "visible first", later: "later-page-2", steps: [show, restore], recorded: false },
	{ order: "pageshow first, recorded", later: "later-page-3", steps: [restore, show], recorded: true },
	{ order: "visible first, recorded", later: "later-page-4", steps: [show, restore], recorded: true },
])(
	"a restored page's view counts on the session a later page stored, $order",
	async ({ later, steps, recorded }) => {
		const first = getSession().id
		const lifecycle = startSessionLifecycle(
			{ serviceName: "web" },
			{
				recorded,
				post: () => undefined,
				// As replay capture does: its restart under a new session starts that session's sink.
				onStart: (record) => {
					if (recorded) startEventSink(CONFIG, record.id)
				},
			},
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
	},
)

it.each([
	{ later: "later-recorded", replaySampled: true, recorded: "true" },
	{ later: "later-unrecorded", replaySampled: false, recorded: "false" },
])(
	"a page that records nothing keeps the recorded flag of the session it takes over, $recorded",
	async ({ later, replaySampled, recorded }) => {
		const rows: Array<Record<string, unknown>> = []
		getSession()
		const lifecycle = startSessionLifecycle(
			{ serviceName: "web" },
			{ recorded: false, post: (row) => void rows.push(row) },
		)
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
		const stored = JSON.parse(sessionStorage.getItem("maple.session") ?? "{}")
		sessionStorage.setItem("maple.session", JSON.stringify({ ...stored, id: later, replaySampled }))

		show()

		expect(rows.at(-1)).toMatchObject({
			session_id: later,
			resource_attributes: { "maple.session.recorded": recorded },
		})
		await lifecycle?.shutdown()
	},
)
