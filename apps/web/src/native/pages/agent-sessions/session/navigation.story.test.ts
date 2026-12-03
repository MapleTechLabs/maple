// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The span cursor, the `?span=` landing and the popover, as the Foldkit `navigation.scene` test checked them.
import { Story } from "@effect/ui/testing"
import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { type SessionData, sessionDataOf } from "./data"
import { SessionMessage as Msg, type Search } from "./messages"
import { landed, listsOf, transcriptLanding, waterfallLanding } from "./navigation"
import { landingOf } from "./Panels"
import { SessionPageNoDeps } from "./SessionPage"
import { popoverSpanOf } from "./SpanPopover"
import {
	argsOf,
	navigated,
	pend,
	type SessionSteps,
	STORY_SESSION,
	STORY_SPANS,
	storyProps,
} from "./story-kit"
import { transcriptRows } from "./transcript-rows"
import { waterfallRowsOf } from "./waterfall-rows"

const DATA: SessionData = sessionDataOf({ data: STORY_SPANS, nextCursor: null }, [], "complete")

/** Entered on `search` with the fixture as the session's only page, its window stamp acknowledged. */
const loaded = (search: Search): SessionSteps => {
	const s = Story.start(SessionPageNoDeps, storyProps(search))
	s.loaded("clock", { nowMs: 1, locale: "en-US" }).loaded("first", { data: STORY_SPANS, nextCursor: null })
	navigated(s)
	return pend(s, "detect", "spanDetail", "spanLogs", "markdown")
}

/** Spends the landing the open view draws, as its Subscription does. */
const spendLanding = (s: SessionSteps, search: Search) => {
	const view = search.view === "transcript" ? "transcript" : "trace"
	const landing = landingOf({ model: s.model, props: storyProps(search), data: DATA }, view)
	if (landing !== undefined)
		s.send(Msg.SpentLanding({ view, spanId: landing.spanId, index: landing.index }))
	return landing
}

describe("agent session span cursor, landing and popover", () => {
	it("a pasted ?span= in Traces centres its row once, puts the cursor on it and opens the popover", () => {
		const search = { view: "trace", span: "chat" }
		const s = loaded(search)
		expect(spendLanding(s, search)).toMatchObject({ spanId: "chat", align: "center", reveal: true })
		expect(s.model.lists).toMatchObject({ landed: true, focusedSpanId: "chat" })
		expect(s.model.lists.scroll).toMatchObject({ align: "center", reveal: true })
		expect(popoverSpanOf(search, DATA)?.span.spanId).toBe("chat")
		const scroll = s.model.lists.scroll
		s.send(Msg.ChangedWaterfallWindow({ window: { items: [], totalSize: 0, scrollMargin: 0 } }))
		expect(s.model.lists.scroll).toEqual(scroll)
		expect(landingOf({ model: s.model, props: storyProps(search), data: DATA }, "trace")).toBeUndefined()
	})

	it("a pasted ?span= in the transcript centres its block and opens no popover", () => {
		const search = { view: "transcript", span: "chat" }
		const s = loaded(search)
		expect(spendLanding(s, search)).toMatchObject({ align: "center", reveal: false })
		expect(s.model.lists.landed).toBe(true)
		expect(popoverSpanOf(search, DATA)).toBeUndefined()
	})

	it("j walks the span rows from the top and Enter opens the one under the cursor", () => {
		const s = loaded({ view: "trace" })
		s.send(Msg.PressedSpanKey({ key: "Next" }))
		expect(s.model.lists.focusedSpanId).toBe("agent")
		s.send(Msg.PressedSpanKey({ key: "Next" }))
		expect(s.model.lists.focusedSpanId).toBe("chat")
		s.send(Msg.PressedSpanKey({ key: "Previous" }))
		expect(s.model.lists.focusedSpanId).toBe("agent")
		s.send(Msg.PressedSpanKey({ key: "Next" })).send(Msg.PressedSpanKey({ key: "Open" }))
		expect(navigated(s)).toEqual({
			url: `/agent-sessions/${STORY_SESSION}?view=trace&span=chat`,
			isReplace: false,
		})
	})

	it("Escape closes an open span, then clears the cursor", () => {
		const s = loaded({ view: "trace", span: "chat" })
		s.send(Msg.PressedSpanKey({ key: "Next" })).send(Msg.PressedSpanKey({ key: "Escape" }))
		expect(navigated(s)).toEqual({ url: `/agent-sessions/${STORY_SESSION}?view=trace`, isReplace: true })
		s.props(storyProps({ view: "trace" }))
		pend(s, "markdown")
		s.send(Msg.PressedSpanKey({ key: "Escape" }))
		expect(s.model.lists.focusedSpanId).toBeNull()
	})

	it("the dialog's own close drops ?span= from the URL", () => {
		const s = loaded({ view: "trace", span: "chat" })
		s.send(Msg.ClickedCloseSpan())
		expect(navigated(s)).toEqual({ url: `/agent-sessions/${STORY_SESSION}?view=trace`, isReplace: true })
	})

	it("the Details and Logs tabs read once they are open", () => {
		const s = loaded({ view: "trace", span: "chat" })
		expect(argsOf(s, "spanDetail")).toBeUndefined()
		expect(argsOf(s, "spanLogs")).toBeUndefined()
		s.send(Msg.PickedSpanTab({ tab: "details" }))
		expect(argsOf(s, "spanDetail")).toMatchObject({ spanId: "chat", readsCache: false })
		expect(argsOf(s, "spanLogs")).toBeUndefined()
		pend(s, "spanDetail")
		s.send(Msg.PickedSpanTab({ tab: "logs" }))
		expect(argsOf(s, "spanLogs")).toMatchObject({ spanId: "chat" })
		expect(argsOf(s, "spanDetail")).toBeUndefined()
	})

	it("Open in Traces view closes the popover, crosses and lands on the row", () => {
		const s = loaded({ span: "tool" })
		s.send(Msg.ClickedOpenInTraceView())
		expect(navigated(s)).toEqual({ url: `/agent-sessions/${STORY_SESSION}?view=trace`, isReplace: false })
		const arrived = { view: "trace" }
		s.props(storyProps(arrived))
		expect(popoverSpanOf(arrived, DATA)).toBeUndefined()
		const lists = listsOf(s.model.lists, "trace")
		const landing = waterfallLanding(
			lists,
			waterfallRowsOf(s.model, DATA),
			s.model.revealedSpanId ?? undefined,
		)
		expect(landed(lists, landing, true).focusedSpanId).toBe("tool")
	})

	it("the waterfall's span keys and the view keys listen on separate document Subscriptions", () => {
		const s = loaded({ view: "trace" })
		expect(new Set(s.subscriptions).size).toBe(s.subscriptions.length)
		expect(Arr.filter(s.subscriptions, Str.includes('"keydown"'))).toHaveLength(2)
	})

	it("the transcript lands on a span's block by its row", () => {
		const s = loaded({ view: "transcript" })
		const rows = transcriptRows(s.model, DATA)
		const landing = transcriptLanding(listsOf(s.model.lists, "transcript"), rows, "chat")
		expect(rows[landing?.index ?? -1]).toMatchObject({ span: { spanId: "chat" } })
	})
})
