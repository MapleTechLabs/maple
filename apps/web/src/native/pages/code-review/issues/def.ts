// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/issues`: props, Model, messages, reads, and the Commands that answer. */
import { type CodeReviewAnalyticsQuery, type CodeReviewFindingsQuery, PrReviewId } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { RELOAD_SPIN } from "@maple/views/data/timing"
import { Duration, Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SEARCH_DEBOUNCE_MS, syncedDraft } from "../../../../page/code-review/kit/search"
import type { PresetValue } from "../../../../page/kit/time-controls"
import { CodeReviewIssuesSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import {
	type CodeReviewWindow,
	GetCodeReviewAnalytics,
	ListCodeReviewFindings,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"

export const IssuesProps = nativePageProps({ search: CodeReviewIssuesSearch })
export type IssuesProps = typeof IssuesProps.Type
export type Search = typeof CodeReviewIssuesSearch.Type

export const DEFAULT_PRESET: PresetValue = "1mo"
export const PAGE = 50
export const MAX_ROWS = 200
/** The id stem of the tab's selects, picker and sheet, as the Foldkit tab named them. */
export const FRAME_ID = "code-review-issues"

export const FilterKey = Schema.Literals(["severity", "category", "state"])
export type FilterKey = typeof FilterKey.Type

export const IssuesMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedClearFilters: {},
	ClickedFinding: { reviewId: PrReviewId },
	ClickedLoadMore: {},
	PickedRepository: { value: Schema.String },
	PickedAuthor: { value: Schema.String },
	PickedFilter: { filter: FilterKey, value: Schema.String },
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedSearchDraft: { value: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	DismissedReview: {},
	SelectedReview: { reviewId: PrReviewId },
})
export type IssuesMessage = typeof IssuesMessage.Type

/** How long Reload shows its spinner. */
export const CompleteIssuesReloadSpin = Command.make(
	"codeReview/CompleteIssuesReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), IssuesMessage.CompletedReloadSpin({ version })),
)

/** The search box's debounce; a newer keystroke bumps the generation. */
export const WaitIssuesSearchDebounce = Command.make(
	"codeReview/WaitIssuesSearchDebounce",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(
			Effect.sleep(Duration.millis(SEARCH_DEBOUNCE_MS)),
			IssuesMessage.ElapsedSearchDebounce({ generation }),
		),
)

export const IssuesModel = Schema.Struct({
	/** Rows asked for: Load more adds a page, up to `MAX_ROWS`; a filter change starts over. */
	limit: Schema.Number,
	/** The search box's input and its debounce generation. */
	searchDraft: Schema.String,
	/** The URL's `q` the draft was last synced with; a new `q` resyncs it (`shownDraft`). */
	draftQ: Schema.NullOr(Schema.String),
	searchGeneration: Schema.Number,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type IssuesModel = typeof IssuesModel.Type

export const entryModel = (search: Search): IssuesModel => ({
	limit: PAGE,
	searchDraft: search.q ?? "",
	draftQ: search.q ?? null,
	searchGeneration: 0,
	refreshVersion: 0,
	isReloading: false,
})

/** The search box's text: the draft, or after the URL's `q` changed under it, `syncedDraft`. */
export const shownDraft = (model: IssuesModel, q: string | undefined): string =>
	model.draftQ === (q ?? null) ? model.searchDraft : syncedDraft(model.searchDraft, q)

const epochOf = (window: AsyncResult.AsyncResult<CodeReviewWindow>) =>
	AsyncResult.isSuccess(window)
		? {
				startTime: toEpochMs(window.value.window.startTime),
				endTime: toEpochMs(window.value.window.endTime),
			}
		: null

export const IssuesDef = Html.component({
	name: "CodeReviewIssuesPage",
	props: IssuesProps,
	model: IssuesModel,
	message: IssuesMessage,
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
		findings: {
			query: ListCodeReviewFindings,
			args: ({ props, model, queries }) => {
				const window = epochOf(queries.window)
				if (window === null) return undefined
				const { search } = props
				const query: CodeReviewFindingsQuery = {
					...window,
					repositoryId: search.repo,
					author: search.author,
					severity: search.severity,
					category: search.category,
					status: search.state,
					q: search.q,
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

export type Queries = Parameters<Parameters<typeof IssuesDef.view>[0]>[0]["queries"]
export type H = Html.H<IssuesMessage>
