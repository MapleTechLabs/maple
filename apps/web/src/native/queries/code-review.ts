// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Code Review pages' reads: the resolved window and the `codeReview.*` reads. Each fetch goes
 * through `ReadCache` under the key the Foldkit tabs built, so a tab change (another island) reuses
 * what the last tab read, as the Foldkit page's retained answers did.
 */
import {
	CodeReviewAnalytics,
	CodeReviewAnalyticsQuery,
	CodeReviewTeam,
	CodeReviewTeamQuery,
} from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { getAnalytics, getTeam } from "../../page/code-review/kit/api"
import { cachedRead } from "./define"

/** Every Code Review read; Try again invalidates it. */
export const CodeReviewTag = Query.Tag("code-review")

/** The page's window resolved against the clock, and the clock it was read at. */
export const CodeReviewWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type CodeReviewWindow = typeof CodeReviewWindow.Type

/**
 * The window the URL's range names. A clock read, not a fetch: it changes only when its inputs do,
 * so a Reload (`refreshVersion`) reads up to now, unsnapped, and nothing else re-reads it.
 */
export class ResolveCodeReviewWindow extends Query.Service<ResolveCodeReviewWindow>()(
	"maple/ResolveCodeReviewWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: CodeReviewWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

const AnalyticsArgs = { orgId: Schema.String, query: CodeReviewAnalyticsQuery }
type AnalyticsArgs = Readonly<{ orgId: string; query: CodeReviewAnalyticsQuery }>

export const analyticsRead = cachedRead({
	operation: "codeReview.analytics",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewAnalytics,
	orgId: ({ orgId }: AnalyticsArgs) => orgId,
	input: ({ query }: AnalyticsArgs) => ({ query }),
	load: ({ query }: AnalyticsArgs) => getAnalytics(query),
})

/** `codeReview.analytics`: the Analytics tab's read, and (without the author) its author list. */
export class GetCodeReviewAnalytics extends Query.Service<GetCodeReviewAnalytics>()(
	"maple/GetCodeReviewAnalytics",
	{
		args: AnalyticsArgs,
		success: CodeReviewAnalytics,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CodeReviewTag],
	},
) {
	static readonly layer = this.toLayer(analyticsRead.fetcher)
}

const TeamArgs = { orgId: Schema.String, query: CodeReviewTeamQuery }
type TeamArgs = Readonly<{ orgId: string; query: CodeReviewTeamQuery }>

export const teamRead = cachedRead({
	operation: "codeReview.team",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewTeam,
	orgId: ({ orgId }: TeamArgs) => orgId,
	input: ({ query }: TeamArgs) => ({ query }),
	load: ({ query }: TeamArgs) => getTeam(query),
})

/** `codeReview.team`: the Team tab's scorecard, totals and activity calendar. */
export class GetCodeReviewTeam extends Query.Service<GetCodeReviewTeam>()("maple/GetCodeReviewTeam", {
	args: TeamArgs,
	success: CodeReviewTeam,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CodeReviewTag],
}) {
	static readonly layer = this.toLayer(teamRead.fetcher)
}
