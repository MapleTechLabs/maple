/** The session page's states, as answers both page versions are drawn from (the package's fixtures). */
import type { AiEvaluationScore, AiSessionSpan } from "@maple/domain/http"
import {
	buildAgentSessionFixture,
	buildCaptureOffFixture,
	buildCleanFixture,
} from "@maple/agent-sessions/testing"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { EVALS_NOW_MS, SESSION_SCORES } from "../../../lab/agent-evals-fixture"
import { toWire } from "../../../lab/session-lab"
import type { AgentSessionSearch } from "../../../route/search"
import { failure } from "../evals/states"
import { buildEventContentFixture, buildEventContentUnreadFixture } from "./events-fixture"

export { failure }

export const SESSION_ID = "lab-session-0f3c9a1e2b7d"
export const SESSION_NOW = EVALS_NOW_MS

/** The read's own failure for a session past the server's span cap. */
export const TOO_LARGE: LoadFailure = {
	...toLoadFailure(new Error("This session is too large to open")),
	_tag: "@maple/http/ai-sessions/AiSessionTooLargeError",
}

const FIXTURES = {
	findings: buildAgentSessionFixture,
	clean: buildCleanFixture,
	captureOff: buildCaptureOffFixture,
	events: buildEventContentFixture,
	eventsUnread: buildEventContentUnreadFixture,
} as const

export type SessionFixture = keyof typeof FIXTURES

/** A fixture's spans as the wire carries them. */
export const spansOf = (fixture: SessionFixture): ReadonlyArray<AiSessionSpan> =>
	toWire(FIXTURES[fixture](), SESSION_ID)

/** A tool span of the findings fixture, opened by `?span=`. */
export const OPEN_SPAN = Option.getOrUndefined(
	Arr.findFirst(spansOf("findings"), (span) => span.genAi.toolName !== undefined),
)?.spanId

/** The fixture's trace ids are not the warehouse's 32-hex ones, so the page reads no scores for them;
 *  the Scores group is held on its own (`scores.parity.test.ts`). */
export const SCORES: ReadonlyArray<AiEvaluationScore> = SESSION_SCORES

export type SessionAnswers = Readonly<{
	search?: typeof AgentSessionSearch.Type | undefined
	/** The org is outside the `llmEvals` rollout: no scores read. */
	isOutsideEvals?: boolean | undefined
	/** The first page's answer; absent keeps it loading. */
	spans?: SessionFixture | "empty" | "failed" | "too-large" | undefined
	/** The scores read: answered, failed, or left out. */
	scores?: "fixture" | "failed" | undefined
}>

const findings = { spans: "findings", scores: "fixture" } as const

export const SESSION_STATES: ReadonlyArray<readonly [string, SessionAnswers]> = [
	["loading", {}],
	["failed", { spans: "failed" }],
	["too-large", { spans: "too-large" }],
	["not-found", { spans: "empty" }],
	[
		"not-found-windowed",
		{ spans: "empty", search: { t: "2026-11-20T10:00:00Z", end: "2026-11-20T11:00:00Z" } },
	],
	["overview", findings],
	["overview-clean", { spans: "clean", scores: "fixture" }],
	["overview-capture-off", { spans: "captureOff", scores: "fixture" }],
	["trace", { ...findings, search: { view: "trace" } }],
	["trace-span", { ...findings, search: { view: "trace", span: OPEN_SPAN } }],
	["flow", { ...findings, search: { view: "flow" } }],
	["transcript", { ...findings, search: { view: "transcript" } }],
	["transcript-tool", { ...findings, search: { view: "transcript", tool: "search" } }],
	// Content captured as events: read from them now, and the same session with them unread.
	["transcript-events", { spans: "events", search: { view: "transcript" } }],
	["transcript-events-unread", { spans: "eventsUnread", search: { view: "transcript" } }],
]
