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
	CodeReviewCiAnalytics,
	CodeReviewCiQuery,
	CodeReviewCiRunsQuery,
	CodeReviewCiRunsResponse,
	CodeReviewDetail,
	CodeReviewFindingsQuery,
	CodeReviewFindingsResponse,
	CodeReviewListQuery,
	CodeReviewListResponse,
	CodeReviewTeam,
	CodeReviewTeamQuery,
	GithubPrReviewConfigResponse,
	GithubPrReviewSettingsResponse,
	PrReviewId,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import {
	getAnalytics,
	getCiAnalytics,
	getPrReviewConfig,
	getPrReviewSettings,
	getReview,
	getTeam,
	listCiRuns,
	listFindings,
	listReviews,
} from "../../page/code-review/kit/api"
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

const CiAnalyticsArgs = { orgId: Schema.String, query: CodeReviewCiQuery }
type CiAnalyticsArgs = Readonly<{ orgId: string; query: CodeReviewCiQuery }>

export const ciAnalyticsRead = cachedRead({
	operation: "codeReview.ciAnalytics",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewCiAnalytics,
	orgId: ({ orgId }: CiAnalyticsArgs) => orgId,
	input: ({ query }: CiAnalyticsArgs) => ({ query }),
	load: ({ query }: CiAnalyticsArgs) => getCiAnalytics(query),
})

/** `codeReview.ciAnalytics`: the CI tab's read, and (without the workflow) its workflow list. */
export class GetCodeReviewCiAnalytics extends Query.Service<GetCodeReviewCiAnalytics>()(
	"maple/GetCodeReviewCiAnalytics",
	{
		args: CiAnalyticsArgs,
		success: CodeReviewCiAnalytics,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CodeReviewTag],
	},
) {
	static readonly layer = this.toLayer(ciAnalyticsRead.fetcher)
}

/** The review sheet's reads; its Try again invalidates only them. */
export const CodeReviewSheetTag = Query.Tag("code-review-sheet")
export const CodeReviewSheetRunsTag = Query.Tag("code-review-sheet-runs")

const DetailArgs = { orgId: Schema.String, reviewId: PrReviewId }
type DetailArgs = Readonly<{ orgId: string; reviewId: PrReviewId }>

export const detailRead = cachedRead({
	operation: "codeReview.getReview",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewDetail,
	orgId: ({ orgId }: DetailArgs) => orgId,
	input: ({ reviewId }: DetailArgs) => ({ params: { reviewId } }),
	load: ({ reviewId }: DetailArgs) => getReview(reviewId),
})

/** `codeReview.getReview`: one review, its report and its pull request's history. */
export class GetCodeReviewDetail extends Query.Service<GetCodeReviewDetail>()("maple/GetCodeReviewDetail", {
	args: DetailArgs,
	success: CodeReviewDetail,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CodeReviewSheetTag],
}) {
	static readonly layer = this.toLayer(detailRead.fetcher)
}

/** The clock the sheet's CI runs window ends at, read once per opened review. */
export class ReadCodeReviewSheetClock extends Query.Service<ReadCodeReviewSheetClock>()(
	"maple/ReadCodeReviewSheetClock",
	{ args: { reviewId: PrReviewId }, success: Schema.Number, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

const RunsArgs = { orgId: Schema.String, query: CodeReviewCiRunsQuery }
type RunsArgs = Readonly<{ orgId: string; query: CodeReviewCiRunsQuery }>

export const ciRunsRead = cachedRead({
	operation: "codeReview.ciRuns",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewCiRunsResponse,
	orgId: ({ orgId }: RunsArgs) => orgId,
	input: ({ query }: RunsArgs) => ({ query }),
	load: ({ query }: RunsArgs) => listCiRuns(query),
})

/** `codeReview.ciRuns`: CI runs, here one pull request's latest. */
export class ListCodeReviewCiRuns extends Query.Service<ListCodeReviewCiRuns>()(
	"maple/ListCodeReviewCiRuns",
	{
		args: RunsArgs,
		success: CodeReviewCiRunsResponse,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CodeReviewSheetRunsTag],
	},
) {
	static readonly layer = this.toLayer(ciRunsRead.fetcher)
}

/** The Issues list; its Try again refetches only it. */
export const CodeReviewFindingsTag = Query.Tag("code-review-findings")

const FindingsArgs = { orgId: Schema.String, query: CodeReviewFindingsQuery }
type FindingsArgs = Readonly<{ orgId: string; query: CodeReviewFindingsQuery }>

export const findingsRead = cachedRead({
	operation: "codeReview.listFindings",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewFindingsResponse,
	orgId: ({ orgId }: FindingsArgs) => orgId,
	input: ({ query }: FindingsArgs) => ({ query }),
	load: ({ query }: FindingsArgs) => listFindings(query),
})

/** `codeReview.listFindings`: the Issues tab's list. */
export class ListCodeReviewFindings extends Query.Service<ListCodeReviewFindings>()(
	"maple/ListCodeReviewFindings",
	{
		args: FindingsArgs,
		success: CodeReviewFindingsResponse,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CodeReviewTag, CodeReviewFindingsTag],
	},
) {
	static readonly layer = this.toLayer(findingsRead.fetcher)
}

/** The Pull requests list; its Try again and polling refetch only it. */
export const CodeReviewListTag = Query.Tag("code-review-list")

const ReviewsArgs = { orgId: Schema.String, query: CodeReviewListQuery }
type ReviewsArgs = Readonly<{ orgId: string; query: CodeReviewListQuery }>

export const reviewsRead = cachedRead({
	operation: "codeReview.listReviews",
	idleTtlMs: IdleTtl.codeReview,
	schema: CodeReviewListResponse,
	orgId: ({ orgId }: ReviewsArgs) => orgId,
	input: ({ query }: ReviewsArgs) => ({ query }),
	load: ({ query }: ReviewsArgs) => listReviews(query),
})

/** `codeReview.listReviews`: the Pull requests tab's list. */
export class ListCodeReviewReviews extends Query.Service<ListCodeReviewReviews>()(
	"maple/ListCodeReviewReviews",
	{
		args: ReviewsArgs,
		success: CodeReviewListResponse,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CodeReviewTag, CodeReviewListTag],
	},
) {
	static readonly layer = this.toLayer(reviewsRead.fetcher)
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

/** The review settings and a repository's rules; a write's re-read invalidates them. */
export const PrReviewSettingsTag = Query.Tag("code-review-settings")
export const PrReviewConfigTag = Query.Tag("code-review-repo-config")

const OrgArgs = { orgId: Schema.String }
type OrgArgs = Readonly<{ orgId: string }>

export const prReviewSettingsRead = cachedRead({
	operation: "integrations.githubGetPrReviewSettings",
	idleTtlMs: IdleTtl.codeReview,
	schema: GithubPrReviewSettingsResponse,
	orgId: ({ orgId }: OrgArgs) => orgId,
	input: () => ({}),
	load: () => getPrReviewSettings,
})

/** `integrations.githubGetPrReviewSettings`: the review model and the default rules. */
export class GetPrReviewSettings extends Query.Service<GetPrReviewSettings>()("maple/GetPrReviewSettings", {
	args: OrgArgs,
	success: GithubPrReviewSettingsResponse,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [PrReviewSettingsTag],
}) {
	static readonly layer = this.toLayer(prReviewSettingsRead.fetcher)
}

const ConfigArgs = { orgId: Schema.String, repositoryId: VcsRepositoryId }
type ConfigArgs = Readonly<{ orgId: string; repositoryId: VcsRepositoryId }>

export const prReviewConfigRead = cachedRead({
	operation: "integrations.githubGetPrReviewConfig",
	idleTtlMs: IdleTtl.codeReview,
	schema: GithubPrReviewConfigResponse,
	orgId: ({ orgId }: ConfigArgs) => orgId,
	input: ({ repositoryId }: ConfigArgs) => ({ params: { repositoryId } }),
	load: ({ repositoryId }: ConfigArgs) => getPrReviewConfig(repositoryId),
})

/** `integrations.githubGetPrReviewConfig`: one repository's rules. */
export class GetPrReviewConfig extends Query.Service<GetPrReviewConfig>()("maple/GetPrReviewConfig", {
	args: ConfigArgs,
	success: GithubPrReviewConfigResponse,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [PrReviewConfigTag],
}) {
	static readonly layer = this.toLayer(prReviewConfigRead.fetcher)
}
