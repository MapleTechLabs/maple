// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Code Review pages' reads: the resolved window and the `codeReview.*` reads. Each fetch goes
 * through the app's query cache, so a tab change (another island) reuses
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
import { Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { resolveWindow, TimeWindow } from "../data/time-range"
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
} from "../pages/code-review/model/kit/api"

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

export const analyticsRead = ({ query }: AnalyticsArgs) => getAnalytics(query)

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
	static readonly layer = this.toLayer(analyticsRead)
}

const CiAnalyticsArgs = { orgId: Schema.String, query: CodeReviewCiQuery }
type CiAnalyticsArgs = Readonly<{ orgId: string; query: CodeReviewCiQuery }>

export const ciAnalyticsRead = ({ query }: CiAnalyticsArgs) => getCiAnalytics(query)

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
	static readonly layer = this.toLayer(ciAnalyticsRead)
}

/** The review sheet's reads; its Try again invalidates only them. */
export const CodeReviewSheetTag = Query.Tag("code-review-sheet")
export const CodeReviewSheetRunsTag = Query.Tag("code-review-sheet-runs")

const DetailArgs = { orgId: Schema.String, reviewId: PrReviewId }
type DetailArgs = Readonly<{ orgId: string; reviewId: PrReviewId }>

export const detailRead = ({ reviewId }: DetailArgs) => getReview(reviewId)

/** `codeReview.getReview`: one review, its report and its pull request's history. */
export class GetCodeReviewDetail extends Query.Service<GetCodeReviewDetail>()("maple/GetCodeReviewDetail", {
	args: DetailArgs,
	success: CodeReviewDetail,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CodeReviewSheetTag],
}) {
	static readonly layer = this.toLayer(detailRead)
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

export const ciRunsRead = ({ query }: RunsArgs) => listCiRuns(query)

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
	static readonly layer = this.toLayer(ciRunsRead)
}

/** The Issues list; its Try again refetches only it. */
export const CodeReviewFindingsTag = Query.Tag("code-review-findings")

const FindingsArgs = { orgId: Schema.String, query: CodeReviewFindingsQuery }
type FindingsArgs = Readonly<{ orgId: string; query: CodeReviewFindingsQuery }>

export const findingsRead = ({ query }: FindingsArgs) => listFindings(query)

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
	static readonly layer = this.toLayer(findingsRead)
}

/** The Pull requests list; its Try again and polling refetch only it. */
export const CodeReviewListTag = Query.Tag("code-review-list")

const ReviewsArgs = { orgId: Schema.String, query: CodeReviewListQuery }
type ReviewsArgs = Readonly<{ orgId: string; query: CodeReviewListQuery }>

export const reviewsRead = ({ query }: ReviewsArgs) => listReviews(query)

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
	static readonly layer = this.toLayer(reviewsRead)
}

const TeamArgs = { orgId: Schema.String, query: CodeReviewTeamQuery }
type TeamArgs = Readonly<{ orgId: string; query: CodeReviewTeamQuery }>

export const teamRead = ({ query }: TeamArgs) => getTeam(query)

/** `codeReview.team`: the Team tab's scorecard, totals and activity calendar. */
export class GetCodeReviewTeam extends Query.Service<GetCodeReviewTeam>()("maple/GetCodeReviewTeam", {
	args: TeamArgs,
	success: CodeReviewTeam,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CodeReviewTag],
}) {
	static readonly layer = this.toLayer(teamRead)
}

/** The review settings and a repository's rules; a write's re-read invalidates them. */
export const PrReviewSettingsTag = Query.Tag("code-review-settings")
export const PrReviewConfigTag = Query.Tag("code-review-repo-config")

const OrgArgs = { orgId: Schema.String }
type OrgArgs = Readonly<{ orgId: string }>

const prReviewSettingsRead = () => getPrReviewSettings

/** `integrations.githubGetPrReviewSettings`: the review model and the default rules. */
export class GetPrReviewSettings extends Query.Service<GetPrReviewSettings>()("maple/GetPrReviewSettings", {
	args: OrgArgs,
	success: GithubPrReviewSettingsResponse,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [PrReviewSettingsTag],
}) {
	static readonly layer = this.toLayer(prReviewSettingsRead)
}

const ConfigArgs = { orgId: Schema.String, repositoryId: VcsRepositoryId }
type ConfigArgs = Readonly<{ orgId: string; repositoryId: VcsRepositoryId }>

export const prReviewConfigRead = ({ repositoryId }: ConfigArgs) => getPrReviewConfig(repositoryId)

/** `integrations.githubGetPrReviewConfig`: one repository's rules. */
export class GetPrReviewConfig extends Query.Service<GetPrReviewConfig>()("maple/GetPrReviewConfig", {
	args: ConfigArgs,
	success: GithubPrReviewConfigResponse,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [PrReviewConfigTag],
}) {
	static readonly layer = this.toLayer(prReviewConfigRead)
}
