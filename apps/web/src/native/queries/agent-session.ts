// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The `/agent-sessions/$sessionId` page's reads: the first page of spans (through `ReadCache` under
 * the Foldkit page's key, so link intent warms it), the background pages past it, the totals of a
 * session larger than a page, the eval scores on its traces and the clock its header reads.
 */
import { Query } from "@effect/ui"
import { MarkdownDocument } from "@foldkit/markdown"
import {
	AiEvaluationScore,
	AiSessionSpan,
	AiSessionSpanCursor,
	GetAiSessionSummaryResponse,
} from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import { readLocale } from "@maple/views/lib/locale"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { getAiSessionEvaluations } from "@maple/web-data/warehouse/ai-evaluations"
import { getAiSessionSpans, getAiSessionSummary } from "@maple/web-data/warehouse/ai-sessions"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { TimeWindow } from "../../data/time-range"
import { AgentSessionsTag } from "./agent-evals"
import { parseMarkdownTexts } from "../../page/kit/markdown"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

export const SESSION_TOO_LARGE_TAG = "@maple/http/ai-sessions/AiSessionTooLargeError"

/** Spans a background page carries, and the floor a too-large page shrinks to. */
export const PAGE_SIZE = 2_000
export const MIN_PAGE_SIZE = 250

/** One page of a session's spans; `nextCursor` null when the page ended the read. */
export const SpansPage = Schema.Struct({
	data: Schema.Array(AiSessionSpan),
	nextCursor: Schema.NullOr(AiSessionSpanCursor),
})
export type SpansPage = typeof SpansPage.Type

export const SessionTotals = Schema.Struct(GetAiSessionSummaryResponse.fields)
export type SessionTotals = typeof SessionTotals.Type

export const SpanScope = Schema.Literals(["ai", "app"])
export type SpanScope = typeof SpanScope.Type

export const SessionArgs = Schema.Struct({
	orgId: Schema.String,
	sessionId: Schema.String,
	/** The link's window, or none for the id across retention. */
	window: Schema.NullOr(TimeWindow),
})
export type SessionArgs = typeof SessionArgs.Type

/** The read's bounds, snapped to the 15s grid; absent keys without a window. */
const sessionInput = (sessionId: string, window: TimeWindow | null) =>
	window === null
		? { sessionId }
		: { sessionId, startTime: snapTimestamp(window.startTime), endTime: snapTimestamp(window.endTime) }

/** The Foldkit page's key input: the window as the link gave it. */
const keyInput = ({ sessionId, window }: SessionArgs) => ({
	sessionId,
	startTime: window?.startTime,
	endTime: window?.endTime,
})

const toPage = <
	P extends {
		readonly data: ReadonlyArray<AiSessionSpan>
		readonly nextCursor?: AiSessionSpanCursor | null | undefined
	},
>(
	page: P,
): SpansPage => ({ data: page.data, nextCursor: page.nextCursor ?? null })

export const firstSpansPageRead = cachedRead({
	operation: "getAiSessionSpans",
	idleTtlMs: IdleTtl.agentSessions,
	schema: SpansPage,
	orgId: (args: SessionArgs) => args.orgId,
	input: keyInput,
	load: ({ sessionId, window }: SessionArgs) =>
		warehouseRead(Effect.map(getAiSessionSpans({ data: sessionInput(sessionId, window) }), toPage)),
})

/** The first page: the session's opening, bounded by the link's window when it carries one. */
export class GetAgentSessionFirstPage extends Query.Service<GetAgentSessionFirstPage>()(
	"maple/GetAgentSessionFirstPage",
	{
		args: SessionArgs,
		success: SpansPage,
		error: LoadFailure,
		staleTime: "Infinity",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(firstSpansPageRead.fetcher)
}

export const MorePageArgs = Schema.Struct({
	...SessionArgs.fields,
	scope: SpanScope,
	after: AiSessionSpanCursor,
	limit: Schema.Number,
	/** Try again's count, so a failed page reads afresh under a new key. */
	attempt: Schema.Number,
})
export type MorePageArgs = typeof MorePageArgs.Type

/** A page past the first, after `after`, of one scope (`ai` first, then the app's own spans). */
export class GetAgentSessionMorePage extends Query.Service<GetAgentSessionMorePage>()(
	"maple/GetAgentSessionMorePage",
	{ args: MorePageArgs, success: SpansPage, error: LoadFailure, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(({ sessionId, window, scope, after, limit }: MorePageArgs) =>
		warehouseRead(
			Effect.map(
				getAiSessionSpans({ data: { ...sessionInput(sessionId, window), scope, after, limit } }),
				toPage,
			),
		),
	)
}

export const totalsRead = cachedRead({
	operation: "getAiSessionSummary",
	idleTtlMs: IdleTtl.agentSessions,
	schema: SessionTotals,
	orgId: (args: SessionArgs) => args.orgId,
	input: keyInput,
	load: ({ sessionId, window }: SessionArgs) =>
		warehouseRead(getAiSessionSummary({ data: sessionInput(sessionId, window) })),
})

/** The whole session's totals, read only for a session larger than one page. */
export class GetAgentSessionTotals extends Query.Service<GetAgentSessionTotals>()(
	"maple/GetAgentSessionTotals",
	{
		args: SessionArgs,
		success: SessionTotals,
		error: LoadFailure,
		staleTime: "Infinity",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(totalsRead.fetcher)
}

export const ScoresArgs = Schema.Struct({
	orgId: Schema.String,
	sessionId: Schema.String,
	window: TimeWindow,
	traceIds: Schema.Array(Schema.String),
	/** Try again's count, so a failed read asks afresh under a new key. */
	attempt: Schema.Number,
})
export type ScoresArgs = typeof ScoresArgs.Type

/** The eval scores written against the session's loaded traces. */
export class GetAgentSessionScores extends Query.Service<GetAgentSessionScores>()(
	"maple/GetAgentSessionScores",
	{
		args: ScoresArgs,
		success: Schema.Array(AiEvaluationScore),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(({ sessionId, window, traceIds }: ScoresArgs) =>
		warehouseRead(
			Effect.map(
				getAiSessionEvaluations({
					data: { sessionId, startTime: window.startTime, endTime: window.endTime, traceIds },
				}),
				(response) => response.scores,
			),
		),
	)
}

export const SessionClock = Schema.Struct({ nowMs: Schema.Number, locale: Schema.String })
export type SessionClock = typeof SessionClock.Type

/** The clock the header's relative times read and the browser's locale, resolved once on entry. */
export class ResolveAgentSessionClock extends Query.Service<ResolveAgentSessionClock>()(
	"maple/ResolveAgentSessionClock",
	{ args: { sessionId: Schema.String }, success: SessionClock, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.zipWith(Clock.currentTimeMillis, readLocale, (nowMs, locale) => ({ nowMs, locale })),
	)
}

/** A message body's markdown parse; `null` for a text the parser rejected (drawn as plain paragraphs). */
export class ParseSessionMarkdown extends Query.Service<ParseSessionMarkdown>()(
	"maple/ParseSessionMarkdown",
	{ args: { text: Schema.String }, success: Schema.NullOr(MarkdownDocument), staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(({ text }) =>
		Effect.map(parseMarkdownTexts([text]), (parsed) => parsed[0]?.document ?? null),
	)
}
