// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The session page's reads, drain and URL steps, as the Foldkit `session.scene` test checked them.
import { Story } from "@effect/ui/testing"
import { AiSessionSpanCursor } from "@maple/domain/http"
import { Array as Arr, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { failure } from "./states"
import { SessionMessage as Msg } from "./messages"
import { SessionPageNoDeps } from "./SessionPage"
import { argsOf, navigated, pend, STORY_SESSION, STORY_SPANS, storyProps } from "./story-kit"

const cursor = (spanId: string) =>
	Schema.decodeSync(AiSessionSpanCursor)({ timestamp: "2026-10-01 12:00:00", spanId })
const CLOCK = { nowMs: 1, locale: "de-DE" }

describe("agent session reads", () => {
	it("entering reads the first page and the clock, and nothing else yet", () => {
		const s = Story.start(SessionPageNoDeps, storyProps())
		expect(argsOf(s, "first")).toEqual({ orgId: "org_acme", sessionId: STORY_SESSION, window: null })
		expect(argsOf(s, "clock")).toEqual({ sessionId: STORY_SESSION })
		expect(argsOf(s, "totals")).toBeUndefined()
		expect(argsOf(s, "scores")).toBeUndefined()
	})

	it("the tool a link carries seeds the span filter", () => {
		expect(Story.start(SessionPageNoDeps, storyProps({ tool: "Bash" })).model.query).toBe("Bash")
	})

	it("an empty first page is the not-found state and stamps nothing", () => {
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: [], nextCursor: null })
		s.expectNone()
		expect(s.model.stamped).toBeNull()
		expect(s.model.more.status).toBe("complete")
	})

	it("a dropped or repeated later page asks for nothing: each page is fetched once", () => {
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: [], nextCursor: cursor("s1") })
		expect(s.model.more.requests).toHaveLength(1)
		expect(argsOf(s, "totals")).toEqual({ orgId: "org_acme", sessionId: STORY_SESSION, window: null })
		const key = s.model.more.key
		pend(s, "totals", "more", "detect")
		s.send(Msg.LandedMorePage({ key: "old", index: 0, nextCursor: null }))
		expect(s.model.more.requests).toHaveLength(1)
		s.send(Msg.LandedMorePage({ key, index: 0, nextCursor: cursor("s2") }))
		expect(s.model.more.requests).toHaveLength(2)
		pend(s, "more")
		s.send(Msg.LandedMorePage({ key, index: 0, nextCursor: cursor("s2") }))
		expect(s.model.more.requests).toHaveLength(2)
		expect(s.model.more.status).toBe("loading")
	})

	it("a session's link stamps its bounds into the URL once, as a replace", () => {
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: STORY_SPANS, nextCursor: null })
		const stamp = navigated(s)
		expect(stamp?.isReplace).toBe(true)
		expect(stamp?.url).toMatch(new RegExp(`^/agent-sessions/${STORY_SESSION}\\?t=.+&end=.+`))
		pend(s, "detect")
		s.send(Msg.LandedTotals())
		s.expectNone()
	})
})

describe("agent session URL steps", () => {
	it("the 2 key opens Traces as a step Back can undo", () => {
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.PressedViewKey({ view: "trace" }))
		expect(navigated(s)).toEqual({ url: `/agent-sessions/${STORY_SESSION}?view=trace`, isReplace: false })
	})

	it("opening a span pushes, moving to another replaces", () => {
		const opened = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		opened.send(Msg.ClickedSpan({ spanId: "a1" }))
		expect(navigated(opened)).toEqual({
			url: `/agent-sessions/${STORY_SESSION}?span=a1`,
			isReplace: false,
		})
		const moved = pend(Story.start(SessionPageNoDeps, storyProps({ span: "a1" })), "clock", "first")
		moved.send(Msg.ClickedSpan({ spanId: "b2" }))
		expect(navigated(moved)).toEqual({ url: `/agent-sessions/${STORY_SESSION}?span=b2`, isReplace: true })
	})
})

describe("agent session view state", () => {
	it("the body view switch flips only when the pressed segment changes", () => {
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: true }))
		expect(s.model.openRows).toEqual(["row:raw"])
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: true }))
		expect(s.model.openRows).toEqual(["row:raw"])
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: false }))
		expect(s.model.openRows).toEqual([])
	})

	it("display options and the ledger toggle in place", () => {
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.ToggledOption({ option: "collapseIdle" }))
		expect(s.model.options.collapseIdle).toBe(false)
		s.send(Msg.ToggledLedgerTool({ name: "Bash" }))
		expect(s.model.ledgerOpen).toBe("Bash")
		s.send(Msg.ToggledLedgerTool({ name: "Bash" }))
		expect(s.model.ledgerOpen).toBeNull()
	})

	it("a measured clamp is recorded once", () => {
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.MeasuredClamp({ key: "k", isClamped: true }))
		s.send(Msg.MeasuredClamp({ key: "k", isClamped: true }))
		expect(s.model.clampedBodies).toEqual(["k"])
	})
})

describe("agent session scores", () => {
	// The fixture's trace ids are readable names; the read takes W3C ids.
	const ids = Arr.dedupe(Arr.map(STORY_SPANS, (span) => span.traceId))
	const hex = (traceId: string) => Str.padStart(32, "0")(String(ids.indexOf(traceId) + 1))
	const wire = Arr.map(STORY_SPANS, (span) => ({ ...span, traceId: hex(span.traceId) }))

	it("an org outside the llmEvals rollout reads no scores", () => {
		const s = Story.start(SessionPageNoDeps, storyProps({}, false))
		s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: null })
		expect(argsOf(s, "scores")).toBeUndefined()
	})

	it("a session with more pages to load waits for them, so the read names every loaded trace", () => {
		const s = Story.start(SessionPageNoDeps, storyProps({}, true))
		s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: cursor("s1") })
		expect(argsOf(s, "scores")).toBeUndefined()
	})

	it("an org in the rollout reads the loaded traces' scores; Try again reads them again", () => {
		const s = Story.start(SessionPageNoDeps, storyProps({}, true))
		s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: null })
		navigated(s)
		expect(argsOf(s, "scores")).toMatchObject({ traceIds: Arr.map(ids, hex), attempt: 0 })
		s.loadFailed("scores", failure)
		pend(s, "detect")
		s.send(Msg.ClickedRetryScores())
		expect(argsOf(s, "scores")).toMatchObject({ attempt: 1 })
	})
})
