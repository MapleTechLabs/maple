// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page's story helpers: props, a small fixture session, and the URL a step navigated to. */
import { Component } from "@effect/ui"
import type { Story } from "@effect/ui/testing"
import { agentSpan, llmSpan, toolSpan, userMessages } from "@maple/agent-sessions/testing"
import { Array as Arr, Option, Predicate } from "effect"
import { AsyncResult } from "effect/reactivity"
import { toWire } from "../../../../lab/session-lab"
import { Navigate } from "../../../app-requests"
import { agentFixtureContext } from "../fixtures"
import type { Search } from "./messages"
import { SessionPageNoDeps } from "./SessionPage"

export const STORY_SESSION = "5f1c2a90-3b7e-4c1d-9a2f-7e0d4b6c8a11"

export type SessionSteps = Story.Steps<typeof SessionPageNoDeps>

export const storyProps = (search: Search = {}, hasLlmEvals = false) => {
	const base = agentFixtureContext("org_acme")
	return { sessionId: STORY_SESSION, search, ...base, context: { ...base.context, hasLlmEvals } }
}

/** An agent run with one model call and one tool call, in one trace. */
export const STORY_SPANS = toWire(
	[
		agentSpan({ spanId: "agent", traceId: "trace-1", startMs: 0, durationMs: 9_000 }),
		llmSpan({
			spanId: "chat",
			parentSpanId: "agent",
			traceId: "trace-1",
			startMs: 100,
			durationMs: 2_000,
			model: "claude-opus-5",
			genAi: { inputMessages: userMessages("fix the flaky retry test") },
		}),
		toolSpan({
			spanId: "tool",
			parentSpanId: "agent",
			traceId: "trace-1",
			startMs: 3_000,
			durationMs: 500,
		}),
	],
	STORY_SESSION,
)

/** A query's current args, by name: an object, or none while the query is not asked for. */
export const argsOf = (s: SessionSteps, name: string): object | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args
	return Predicate.isObject(args) || Arr.isArray(args) ? args : undefined
}

/** The pending navigation, resolved: its URL and whether it replaces the entry. */
export const navigated = (s: SessionSteps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: decodeURIComponent(String(args.url)), isReplace: args.isReplace === true }
		: null
}

type QueryName = Extract<keyof SessionSteps["queries"], string>

const hasNoResult = (result: unknown): boolean =>
	Arr.isArray(result)
		? Arr.some(result, (entry) =>
				hasNoResult(Predicate.hasProperty(entry, "result") ? entry.result : entry),
			)
		: AsyncResult.isAsyncResult(result) && AsyncResult.isInitial(result)

/** Keeps each named read that is asked for and has no result in flight, so the next step can be sent. */
export const pend = (s: SessionSteps, ...names: ReadonlyArray<QueryName>): SessionSteps => {
	Arr.forEach(names, (name) => {
		if (argsOf(s, name) !== undefined && hasNoResult(s.queries[name])) s.keepPending(name)
	})
	return s
}
