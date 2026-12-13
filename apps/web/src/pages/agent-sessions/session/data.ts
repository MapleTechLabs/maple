/** What every session view reads, built from the pages in hand, and the drain's next request. */
import { floor as mathFloor } from "@maple/math"
import {
	buildSessionSummary,
	buildSessionTurns,
	type SessionSummary,
	sessionToolResults,
	type SessionToolResults,
	type SessionTurn,
} from "@maple/agent-sessions"
import type { AiSessionSpan } from "@maple/domain/http"
import { Number as Num, Array as Arr } from "effect"
import { MIN_PAGE_SIZE, PAGE_SIZE, type SpansPage } from "../../../queries/agent-session"
import { type MoreRequest, type MoreState, SESSION_VIEWS, type SessionView } from "./messages"

/** How far a large session has loaded. */
export type LoadProgress = Readonly<{
	phase: "agent" | "app" | "complete" | "failed"
	agentSpansComplete: boolean
	loadedSpans: number
	loadedAgentSpans: number
}>

export type SessionData = Readonly<{
	spans: ReadonlyArray<AiSessionSpan>
	turns: ReadonlyArray<SessionTurn>
	summary: SessionSummary
	toolResults: SessionToolResults
	progress: LoadProgress | undefined
}>

/** A landed background page with the scope it was asked for. */
export type LandedPage = Readonly<{ scope: "ai" | "app"; page: SpansPage }>

/** First occurrence wins, page order kept. */
const dedupeInOrder = (spans: ReadonlyArray<AiSessionSpan>): ReadonlyArray<AiSessionSpan> => {
	const seen = new Set<string>()
	return Arr.filter(spans, (span) => {
		if (seen.has(span.spanId)) return false
		seen.add(span.spanId)
		return true
	})
}

const pagesOf = (landed: ReadonlyArray<LandedPage>, scope: "ai" | "app") =>
	Arr.flatMap(landed, (entry) => (entry.scope === scope ? [entry.page] : []))

/** Every span loaded so far: the first page, then the agent's pages, then the app's. */
const loadedSpans = (first: SpansPage, landed: ReadonlyArray<LandedPage>) =>
	dedupeInOrder([
		...first.data,
		...Arr.flatMap(pagesOf(landed, "ai"), (page) => page.data),
		...Arr.flatMap(pagesOf(landed, "app"), (page) => page.data),
	])

/** `undefined` for a session that fit its first page: then the spans in hand are the session. */
const progressOf = (
	first: SpansPage,
	landed: ReadonlyArray<LandedPage>,
	status: MoreState["status"],
	spans: ReadonlyArray<AiSessionSpan>,
): LoadProgress | undefined => {
	if (first.nextCursor === null) return undefined
	const agentPages = pagesOf(landed, "ai")
	const agentDone =
		agentPages.length > 0 && agentPages[Num.decrement(agentPages.length)]?.nextCursor === null
	return {
		phase:
			status === "failed" ? "failed" : status === "complete" ? "complete" : agentDone ? "app" : "agent",
		agentSpansComplete: agentDone,
		loadedSpans: spans.length,
		loadedAgentSpans: Arr.filter(spans, (span) => span.isAiSpan).length,
	}
}

// The pages in hand are immutable, so the first page's identity and the landed pages' count key the
// result: a scroll or tooltip step reuses it instead of rebuilding the turns.
const built = new WeakMap<SpansPage, Readonly<{ key: string; data: SessionData }>>()

export const sessionDataOf = (
	first: SpansPage,
	landed: ReadonlyArray<LandedPage>,
	status: MoreState["status"],
): SessionData => {
	const key = `${landed.length}:${status}`
	const hit = built.get(first)
	if (hit !== undefined && hit.key === key) return hit.data
	const spans = loadedSpans(first, landed)
	const turns = buildSessionTurns(spans)
	const data = {
		spans,
		turns,
		summary: buildSessionSummary({ spans, turns }),
		toolResults: sessionToolResults(Arr.flatMap(turns, (turn) => turn.spans)),
		progress: progressOf(first, landed, status, spans),
	}
	built.set(first, { key, data })
	return data
}

const isSessionView = (value: string): value is SessionView =>
	Arr.some(SESSION_VIEWS, (view) => view === value)

/** An unknown or absent `?view=` reads as the Overview: the param is a hint from a link. */
export const viewOf = (view: string | undefined): SessionView =>
	view !== undefined && isSessionView(view) ? view : "overview"

/** A fresh drain for the first page read `key`, started when the page did not end the session. */
export const startedDrain = (key: string, nextCursor: SpansPage["nextCursor"]): MoreState => ({
	key,
	firstCursor: nextCursor,
	requests: nextCursor === null ? [] : [{ scope: "ai", after: nextCursor, limit: PAGE_SIZE, attempt: 0 }],
	status: nextCursor === null ? "complete" : "loading",
})

/** After the last request's page landed: the next agent page, then the app's from the first cursor. */
export const afterLanded = (more: MoreState, nextCursor: SpansPage["nextCursor"]): MoreState => {
	const last = more.requests.at(-1)
	if (last === undefined) return more
	const next = (scope: "ai" | "app", after: NonNullable<SpansPage["nextCursor"]>): MoreState => ({
		...more,
		requests: [...more.requests, { scope, after, limit: last.limit, attempt: 0 }],
	})
	if (nextCursor !== null) return next(last.scope, nextCursor)
	if (last.scope === "ai" && more.firstCursor !== null) return next("app", more.firstCursor)
	return { ...more, status: "complete" }
}

/** The last request failed: a too-large page asks again at half the size, down to the floor. */
export const afterFailed = (more: MoreState, isTooLarge: boolean): MoreState => {
	const last = more.requests.at(-1)
	if (last === undefined) return more
	if (!isTooLarge || last.limit <= MIN_PAGE_SIZE) return { ...more, status: "failed" }
	const halved: MoreRequest = {
		...last,
		limit: Num.ReducerMax.combine(MIN_PAGE_SIZE, mathFloor(Num.divideUnsafe(last.limit, 2))),
	}
	return { ...more, requests: [...more.requests.slice(0, -1), halved] }
}

/** Try again: the failed page reads afresh under a new attempt. */
export const retried = (more: MoreState): MoreState => {
	const last = more.requests.at(-1)
	if (more.status !== "failed" || last === undefined) return more
	return {
		...more,
		status: "loading",
		requests: [...more.requests.slice(0, -1), { ...last, attempt: Num.increment(last.attempt) }],
	}
}
