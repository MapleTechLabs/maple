// The session page's reads, drain and URL steps, as the Foldkit `session.scene` test checked them.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { AiSessionSpanCursor } from "@maple/domain/http"
import { Array as Arr, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { RefreshAgentSessions } from "../Parts"
import { failure } from "./states"
import { SessionMessage as Msg } from "./messages"
import { SessionPageNoDeps } from "./SessionPage"
import { argsOf, navigated, pend, STORY_SESSION, STORY_SPANS, storyProps } from "./story-kit"

const cursor = (spanId: string) =>
	Schema.decodeSync(AiSessionSpanCursor)({ timestamp: "2026-10-01 12:00:00", spanId })
const CLOCK = { nowMs: Date.UTC(2030, 0, 1), locale: "de-DE" }

it("agent session reads", () => {
	{
		// entering reads the first page and the clock, and nothing else yet
		const s = Story.start(SessionPageNoDeps, storyProps())
		expect.soft(argsOf(s, "first")).toEqual({ orgId: "org_acme", sessionId: STORY_SESSION, window: null })
		expect.soft(argsOf(s, "clock")).toEqual({ sessionId: STORY_SESSION })
		expect.soft(argsOf(s, "totals")).toBeUndefined()
		expect.soft(argsOf(s, "scores")).toBeUndefined()
	}

	// the tool a link carries seeds the span filter
	expect.soft(Story.start(SessionPageNoDeps, storyProps({ tool: "Bash" })).model.query).toBe("Bash")

	{
		// an empty first page is the not-found state and stamps nothing
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: [], nextCursor: null })
		s.expectNone()
		expect.soft(s.model.stamped).toBeNull()
		expect.soft(s.model.more.status).toBe("complete")
	}
	{
		// a dropped or repeated later page asks for nothing: each page is fetched once
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: [], nextCursor: cursor("s1") })
		expect.soft(s.model.more.requests).toHaveLength(1)
		expect
			.soft(argsOf(s, "totals"))
			.toEqual({ orgId: "org_acme", sessionId: STORY_SESSION, window: null })
		const key = s.model.more.key
		pend(s, "totals", "more", "detect")
		s.send(Msg.LandedMorePage({ key: "old", index: 0, nextCursor: null }))
		expect.soft(s.model.more.requests).toHaveLength(1)
		s.send(Msg.LandedMorePage({ key, index: 0, nextCursor: cursor("s2") }))
		expect.soft(s.model.more.requests).toHaveLength(2)
		pend(s, "more")
		s.send(Msg.LandedMorePage({ key, index: 0, nextCursor: cursor("s2") }))
		expect.soft(s.model.more.requests).toHaveLength(2)
		expect.soft(s.model.more.status).toBe("loading")
	}
	{
		// a session's link stamps its bounds into the URL once, as a replace
		const s = Story.start(SessionPageNoDeps, storyProps())
		s.loaded("clock", CLOCK).loaded("first", { data: STORY_SPANS, nextCursor: null })
		const stamp = navigated(s)
		expect.soft(stamp?.isReplace).toBe(true)
		expect.soft(stamp?.url).toMatch(new RegExp(`^/agent-sessions/${STORY_SESSION}\\?t=.+&end=.+`))
		pend(s, "detect")
		s.send(Msg.LandedTotals())
		s.expectNone()
	}
	{
		// a session still writing stamps no end, so a reload reads what came since
		const s = Story.start(SessionPageNoDeps, storyProps())
		const nowMs = Date.parse("2026-08-19T10:02:00Z")
		s.loaded("clock", { ...CLOCK, nowMs }).loaded("first", { data: STORY_SPANS, nextCursor: null })
		pend(s, "detect")
		s.expectNone()
		expect.soft(s.model.stamped).toBeNull()
	}
	{
		// a first page that beats the clock waits for it: only the clock tells whether the session ended
		const early = (nowMs: number) => {
			const s = Story.start(SessionPageNoDeps, storyProps())
			s.loaded("first", { data: STORY_SPANS, nextCursor: null })
			expect.soft(s.model.stamped).toBeNull()
			return s.loaded("clock", { ...CLOCK, nowMs })
		}
		expect.soft(early(Date.parse("2026-08-19T10:02:00Z")).model.stamped).toBeNull()
		// hours of quiet are a pause between turns, not an end
		expect.soft(early(Date.parse("2026-08-19T18:00:00Z")).model.stamped).toBeNull()
		expect.soft(early(CLOCK.nowMs).model.stamped).toMatch(/end=/)
	}
})

it("a failed session reads again on Try again", () => {
	const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock")
	s.loadFailed("first", failure)
	s.send(Msg.ClickedRetrySession())
	expect(Arr.map(s.pending, (r) => r.command.name)).toContain(RefreshAgentSessions.key)
	s.resolve(RefreshAgentSessions, Component.noop)
})

it("agent session URL steps", () => {
	// the 2 key opens Traces as a step Back can undo
	const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
	s.send(Msg.PressedViewKey({ view: "trace" }))
	expect
		.soft(navigated(s))
		.toEqual({ url: `/agent-sessions/${STORY_SESSION}?view=trace`, isReplace: false })

	// opening a span pushes, moving to another replaces
	const opened = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
	opened.send(Msg.ClickedSpan({ spanId: "a1" }))
	expect.soft(navigated(opened)).toEqual({
		url: `/agent-sessions/${STORY_SESSION}?span=a1`,
		isReplace: false,
	})
	const moved = pend(Story.start(SessionPageNoDeps, storyProps({ span: "a1" })), "clock", "first")
	moved.send(Msg.ClickedSpan({ spanId: "b2" }))
	expect
		.soft(navigated(moved))
		.toEqual({ url: `/agent-sessions/${STORY_SESSION}?span=b2`, isReplace: true })
})

it("agent session view state", () => {
	{
		// the body view switch flips only when the pressed segment changes
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: true }))
		expect.soft(s.model.openRows).toEqual(["row:raw"])
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: true }))
		expect.soft(s.model.openRows).toEqual(["row:raw"])
		s.send(Msg.PressedBodyView({ key: "row:raw", isRaw: false }))
		expect.soft(s.model.openRows).toEqual([])
	}
	{
		// display options and the ledger toggle in place
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.ToggledOption({ option: "collapseIdle" }))
		expect.soft(s.model.options.collapseIdle).toBe(false)
		s.send(Msg.ToggledLedgerTool({ name: "Bash" }))
		expect.soft(s.model.ledgerOpen).toBe("Bash")
		s.send(Msg.ToggledLedgerTool({ name: "Bash" }))
		expect.soft(s.model.ledgerOpen).toBeNull()
	}
	{
		// a measured clamp is recorded once
		const s = pend(Story.start(SessionPageNoDeps, storyProps()), "clock", "first")
		s.send(Msg.MeasuredClamp({ key: "k", isClamped: true }))
		s.send(Msg.MeasuredClamp({ key: "k", isClamped: true }))
		expect.soft(s.model.clampedBodies).toEqual(["k"])
	}
})

describe("agent session scores", () => {
	// The fixture's trace ids are readable names; the read takes W3C ids.
	const ids = Arr.dedupe(Arr.map(STORY_SPANS, (span) => span.traceId))
	const hex = (traceId: string) => Str.padStart(32, "0")(String(ids.indexOf(traceId) + 1))
	const wire = Arr.map(STORY_SPANS, (span) => ({ ...span, traceId: hex(span.traceId) }))

	it("an org outside the llmEvals rollout reads no scores", () => {
		{
			const s = Story.start(SessionPageNoDeps, storyProps({}, false))
			s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: null })
			expect.soft(argsOf(s, "scores")).toBeUndefined()
		}
		{
			// a session with more pages to load waits for them, so the read names every loaded trace
			const s = Story.start(SessionPageNoDeps, storyProps({}, true))
			s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: cursor("s1") })
			expect.soft(argsOf(s, "scores")).toBeUndefined()
		}
		{
			// an org in the rollout reads the loaded traces' scores; Try again reads them again
			const s = Story.start(SessionPageNoDeps, storyProps({}, true))
			s.loaded("clock", CLOCK).loaded("first", { data: wire, nextCursor: null })
			navigated(s)
			expect.soft(argsOf(s, "scores")).toMatchObject({ traceIds: Arr.map(ids, hex), attempt: 0 })
			s.loadFailed("scores", failure)
			pend(s, "detect")
			s.send(Msg.ClickedRetryScores())
			expect.soft(argsOf(s, "scores")).toMatchObject({ attempt: 1 })
		}
	})
})
