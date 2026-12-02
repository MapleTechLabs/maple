// Baselines: the Foldkit Local sessions page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { PAGE_SIZE } from "../../../page/sessions/fetch"
import { Message } from "../../../page/sessions/message"
import type { Model } from "../../../page/sessions/model"
import { init, update } from "../../../page/sessions/update"
import { view } from "../../../page/sessions/view"
import type { NativeContext } from "../../context"
import { foldkitPageHtml, pageContext, TEST_NOW_MS, testContext } from "../../testing/context"
import { FIXTURE_SESSION_FACETS, FIXTURE_SESSIONS, sessionRow } from "./sessions-fixtures"

const FAILURE = toLoadFailure(new Error("chDB is not running"))

type Answer = "pending" | "failed" | Readonly<{ rows: ReadonlyArray<ReturnType<typeof sessionRow>> }>

/** Entered at `search` with the clock read, then the list and facets answered. */
const settled = (context: NativeContext, list: Answer, facets: "pending" | "failed" | "loaded"): Model => {
	const page = pageContext(context)
	const step = (model: Model, message: Message) => update(model, message, page).model
	const clocked = step(init(page).model, Message.CompletedReadClock({ nowMs: TEST_NOW_MS }))
	const sessionsKey = clocked.sessions.key ?? ""
	const facetsKey = clocked.facets.key ?? ""
	const messages: ReadonlyArray<Message> = [
		...(list === "pending"
			? []
			: list === "failed"
				? [Message.FailedFetchSessions({ key: sessionsKey, failure: FAILURE })]
				: [
						Message.SucceededFetchSessions({
							key: sessionsKey,
							data: { pages: [list.rows], hasNextPage: list.rows.length === PAGE_SIZE },
							fetchedAtMs: TEST_NOW_MS,
						}),
					]),
		...(facets === "pending"
			? []
			: facets === "failed"
				? [Message.FailedFetchFacets({ key: facetsKey, failure: FAILURE })]
				: [
						Message.SucceededFetchFacets({
							key: facetsKey,
							facets: FIXTURE_SESSION_FACETS,
							fetchedAtMs: TEST_NOW_MS,
						}),
					]),
	]
	return Arr.reduce(messages, clocked, step)
}

export type SessionsState = Readonly<{
	name: string
	search: string
	list: Answer
	facets: "pending" | "failed" | "loaded"
}>

const LOADED = { rows: FIXTURE_SESSIONS }

export const SESSIONS_STATES: ReadonlyArray<SessionsState> = [
	{ name: "loading", search: "", list: "pending", facets: "pending" },
	{ name: "loaded", search: "", list: LOADED, facets: "loaded" },
	{
		name: "filtered",
		search: "errors=1&service=web&browser=Firefox&q=cart",
		list: LOADED,
		facets: "loaded",
	},
	{
		name: "more",
		search: "",
		list: { rows: Arr.makeBy(PAGE_SIZE, (index) => sessionRow(index)) },
		facets: "loaded",
	},
	{ name: "empty", search: "", list: { rows: [] }, facets: "loaded" },
	{ name: "empty-filtered", search: "errors=1", list: { rows: [] }, facets: "loaded" },
	{ name: "failed", search: "", list: "failed", facets: "failed" },
]

describe("local sessions baselines", () => {
	it.each(SESSIONS_STATES)("$name", async (state) => {
		const context = testContext("/sessions", state.search)
		const html = await foldkitPageHtml(view, settled(context, state.list, state.facets), context)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
