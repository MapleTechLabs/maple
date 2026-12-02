// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page on fixture data: its reads answered from a state's answers, app requests dropped. */
import { SpanDetailQuery, SpanLogsQuery } from "@maple/views/kit/traces/SpanQueries"
import { Effect, Layer, Stream } from "effect"
import {
	GetAgentSessionFirstPage,
	GetAgentSessionMorePage,
	GetAgentSessionScores,
	GetAgentSessionTotals,
	ParseSessionMarkdown,
	ResolveAgentSessionClock,
	type SpansPage,
} from "../../../queries/agent-session"
import { agentFixtureLayer, agentIslandLayers } from "../fixtures"
import { detectAnswer } from "../list/states"
import { failure, SCORES, SESSION_NOW, type SessionAnswers, spansOf, TOO_LARGE } from "./states"

const firstPage = (answers: SessionAnswers): Effect.Effect<SpansPage, typeof failure> => {
	switch (answers.spans) {
		case undefined:
			return Effect.never
		case "failed":
			return Effect.fail(failure)
		case "too-large":
			return Effect.fail(TOO_LARGE)
		case "empty":
			return Effect.succeed({ data: [], nextCursor: null })
		default:
			return Effect.succeed({ data: spansOf(answers.spans), nextCursor: null })
	}
}

/** The session's own reads for a state. */
export const sessionData = (answers: SessionAnswers) => sessionReads(firstPage(answers), answers)

/** The session's reads over any first page: a lab's own spans (the transcript bench's large session). */
export const sessionReads = (first: Effect.Effect<SpansPage, typeof failure>, answers: SessionAnswers = {}) =>
	Layer.mergeAll(
		ResolveAgentSessionClock.toLayer(() => Effect.succeed({ nowMs: SESSION_NOW, locale: "en-US" })),
		GetAgentSessionFirstPage.toLayer(() => first),
		GetAgentSessionMorePage.toLayer(() => Effect.never),
		GetAgentSessionTotals.toLayer(() => Effect.never),
		GetAgentSessionScores.toLayer(() =>
			answers.scores === undefined
				? Effect.never
				: answers.scores === "failed"
					? Effect.fail(failure)
					: Effect.succeed(SCORES),
		),
		// The popover's lazy reads stay in flight; markdown parses for real.
		SpanDetailQuery.toLayer(() => Stream.never),
		SpanLogsQuery.toLayer(() => Stream.never),
		ParseSessionMarkdown.layer,
	)

/** Every service the session page needs, app requests dropped. */
export const sessionFixtureLayer = (answers: SessionAnswers) =>
	Layer.mergeAll(sessionData(answers), agentFixtureLayer({ detect: detectAnswer }))

/** The session's reads with the real app requests, for the shell lab's island. */
export const sessionIslandLayers = (answers: SessionAnswers) =>
	[sessionData(answers), ...agentIslandLayers({ detect: detectAnswer })] as const

/** The page over a lab's own spans, app requests dropped. */
export const sessionSpansFixtureLayer = (spans: SpansPage["data"]) =>
	Layer.mergeAll(
		sessionReads(Effect.succeed({ data: spans, nextCursor: null })),
		agentFixtureLayer({ detect: detectAnswer }),
	)
