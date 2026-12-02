// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/pull-requests`: props, Model, messages, reads, and the Commands that answer. */
import {
	type CodeReviewAnalyticsQuery,
	type CodeReviewListQuery,
	CodeReviewSortKey,
	PrReviewId,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { RELOAD_SPIN } from "@maple/views/data/timing"
import { Duration, Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SEARCH_DEBOUNCE_MS } from "../../../../page/code-review/kit/search"
import type { PresetValue } from "../../../../page/kit/time-controls"
import { CodeReviewPullRequestsSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	type CodeReviewWindow,
	CodeReviewListTag,
	GetCodeReviewAnalytics,
	ListCodeReviewReviews,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"

export const PullRequestsProps = nativePageProps({ search: CodeReviewPullRequestsSearch })
export type PullRequestsProps = typeof PullRequestsProps.Type
export type Search = typeof CodeReviewPullRequestsSearch.Type

export const DEFAULT_PRESET: PresetValue = "1mo"
export const PAGE = 50
export const MAX_ROWS = 200
/** The id stem of the tab's selects, picker and sheet, as the Foldkit tab named them. */
export const FRAME_ID = "code-review-pull-requests"

export const STATUS_LABELS = {
	all: "All statuses",
	completed: "Completed",
	running: "Reviewing",
	queued: "Queued",
	failed: "Failed",
	skipped: "Skipped",
} as const

export const PullRequestsMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedClearFilters: {},
	ClickedReview: { reviewId: PrReviewId },
	/** A row's author or repository, which narrows the list to it. */
	ClickedAuthor: { author: Schema.String },
	ClickedRepository: { repo: VcsRepositoryId },
	ClickedLoadMore: {},
	ClickedSort: { key: CodeReviewSortKey },
	TickedPoll: {},
	PickedRepository: { value: Schema.String },
	PickedAuthor: { value: Schema.String },
	PickedStatus: { value: Schema.String },
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	/** The URL's `q` changed (or the page entered): the draft follows it unless it already means it. */
	ChangedUrlQuery: { q: Schema.String },
	DismissedReview: {},
	SelectedReview: { reviewId: PrReviewId },
})
export type PullRequestsMessage = typeof PullRequestsMessage.Type

/** How long Reload shows its spinner. */
export const CompletePullRequestsReloadSpin = Command.make(
	"codeReview/CompletePullRequestsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), PullRequestsMessage.CompletedReloadSpin({ version })),
)

/** The search box's debounce; a newer keystroke bumps the generation. */
export const WaitPullRequestsSearchDebounce = Command.make(
	"codeReview/WaitPullRequestsSearchDebounce",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(
			Effect.sleep(Duration.millis(SEARCH_DEBOUNCE_MS)),
			PullRequestsMessage.ElapsedSearchDebounce({ generation }),
		),
)

/** Try again and each poll tick: only the list refetches. */
export class RefreshPullRequests extends Command.Service<RefreshPullRequests>()(
	"codeReview/RefreshPullRequests",
	{ invalidates: () => [CodeReviewListTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const PullRequestsModel = Schema.Struct({
	/** Rows asked for: Load more adds a page, up to `MAX_ROWS`; a filter change starts over. */
	limit: Schema.Number,
	/** The search box's input and its debounce generation. */
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type PullRequestsModel = typeof PullRequestsModel.Type

export const entryModel = (search: Search): PullRequestsModel => ({
	limit: PAGE,
	searchDraft: search.q ?? "",
	searchGeneration: 0,
	refreshVersion: 0,
	isReloading: false,
})

const epochOf = (window: AsyncResult.AsyncResult<CodeReviewWindow>) =>
	AsyncResult.isSuccess(window)
		? {
				startTime: toEpochMs(window.value.window.startTime),
				endTime: toEpochMs(window.value.window.endTime),
			}
		: null

export const PullRequestsDef = Html.component({
	name: "CodeReviewPullRequestsPage",
	props: PullRequestsProps,
	model: PullRequestsModel,
	message: PullRequestsMessage,
	queries: {
		window: {
			query: ResolveCodeReviewWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		github: { query: GithubStatus, args: ({ props }) => ({ orgId: props.context.orgId }) },
		reviews: {
			query: ListCodeReviewReviews,
			args: ({ props, model, queries }) => {
				const window = epochOf(queries.window)
				if (window === null) return undefined
				const { search } = props
				const query: CodeReviewListQuery = {
					...window,
					repositoryId: search.repo,
					author: search.author,
					status: search.status,
					q: search.q,
					sortBy: search.sortBy,
					sortDir: search.sortDir,
					limit: model.limit,
				}
				return { orgId: props.context.orgId, query }
			},
		},
		// The author select's list: the window and repository, every author.
		authors: {
			query: GetCodeReviewAnalytics,
			args: ({ props, queries }) => {
				const window = epochOf(queries.window)
				if (window === null) return undefined
				const query: CodeReviewAnalyticsQuery = {
					...window,
					repositoryId: props.search.repo,
					author: undefined,
				}
				return { orgId: props.context.orgId, query }
			},
		},
	},
})

export type Queries = Parameters<Parameters<typeof PullRequestsDef.view>[0]>[0]["queries"]
export type H = Html.H<PullRequestsMessage>
