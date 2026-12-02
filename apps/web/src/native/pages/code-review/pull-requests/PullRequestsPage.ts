// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/pull-requests`: every reviewed pull request in a window, sortable and searchable. */
import { type CodeReviewListResponse, VcsRepositoryId } from "@maple/domain/http"
import { Component, Subscription } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { Array as Arr, Duration, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { draftQuery, syncedDraft } from "../../../../page/code-review/kit/search"
import { urlSortPatch } from "../../../../page/kit/table-sort"
import * as TimeRangePickerFoldkit from "../../../../page/kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import {
	GetCodeReviewAnalytics,
	GetCodeReviewDetail,
	ListCodeReviewCiRuns,
	ListCodeReviewReviews,
	ReadCodeReviewSheetClock,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ALL, CodeReviewFilters, FilterSelect, item } from "../kit/Filters"
import { breadcrumbsOf, CodeReviewLayout } from "../kit/Layout"
import { ReviewTableSkeleton } from "../kit/ListSkeletons"
import { SearchBox } from "../kit/Parts"
import { ReviewSheetEvents } from "../sheet/def"
import { ReviewSheet, reviewSheetLayers } from "../sheet/ReviewSheet"
import {
	CompletePullRequestsReloadSpin,
	DEFAULT_PRESET,
	entryModel,
	FRAME_ID,
	type H,
	MAX_ROWS,
	PAGE,
	PullRequestsDef,
	PullRequestsMessage as Msg,
	type PullRequestsModel,
	type Queries,
	RefreshPullRequests,
	type Search,
	STATUS_LABELS,
	WaitPullRequestsSearchDebounce,
} from "./def"
import { ReviewTable, type Sort } from "./view-table"

/** How often the list refetches while a review is queued or running. */
const POLL = Duration.seconds(5)

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** The active sort; newest review first when the URL names none. */
export const sortOf = (search: Search): Sort => ({
	sortBy: search.sortBy ?? "reviewed",
	sortDir: search.sortDir ?? "desc",
})

type Status = NonNullable<Search["status"]>
const isStatus = (value: string): value is Status =>
	value === "completed" ||
	value === "failed" ||
	value === "skipped" ||
	value === "running" ||
	value === "queued"

/** Whether a review on screen is still queued or running, so the list polls. */
export const isActive = (response: CodeReviewListResponse | null) =>
	response !== null &&
	Arr.some(response.reviews, (review) => review.status === "queued" || review.status === "running")

const isFiltered = (search: Search) =>
	search.repo !== undefined ||
	search.author !== undefined ||
	search.status !== undefined ||
	search.q !== undefined

const Content = (h: H, model: PullRequestsModel, search: Search, queries: Queries, timeZone: string) => {
	const failure = failureOf(queries.reviews)
	if (failure !== null)
		return ErrorState(h, { failure, title: "Couldn't load pull requests", onRetry: Msg.ClickedRetry() })
	const response = valueOf(queries.reviews)
	if (response === null) return ReviewTableSkeleton(h)
	if (response.reviews.length === 0)
		return isFiltered(search)
			? FilteredEmpty(h, {
					noun: "reviews",
					onClear: Msg.ClickedClearFilters(),
					className: emptyFrameClass("dashed"),
				})
			: Empty(h, emptyFrameClass("dashed")).children(
					EmptyHeader(h).children(
						EmptyTitle(h).children("No reviews in this window"),
						EmptyDescription(h).children(
							"Reviews appear here once a pull request is opened on a reviewed repository.",
						),
					),
				)
	return VStack(h, { gap: "3" }).children(
		ReviewTable(h, response.reviews, sortOf(search), {
			selected: search.review,
			nowMs: valueOf(queries.window)?.nowMs ?? 0,
			timeZone,
		}),
		response.nextCursor === null
			? null
			: ListFooter(h, {
					shown: response.reviews.length,
					noun: "reviews",
					hasMore: model.limit < MAX_ROWS,
					isCapped: model.limit >= MAX_ROWS,
					isLoading: queries.reviews.waiting,
					onLoadMore: Msg.ClickedLoadMore(),
				}),
	)
}

const isRepositoryId = Schema.is(VcsRepositoryId)
const searchHref = (search: Search) => hrefOf(AppRoute.CodeReviewPullRequests({ search }))
const go = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

type Impl = Parameters<typeof PullRequestsDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRetry: unknown }>
type Step = Parameters<Update["ClickedRetry"]>[0]

/** A new URL; any change but the open review starts the list over at one page. */
const navigate = ($: Step, patch: Partial<Search>) => {
	const isFilter = Arr.some(Rec.keys<string, unknown>(patch), (key) => key !== "review")
	const run = go({ ...$.props.search, ...patch })
	return isFilter ? $.evolve({ limit: PAGE }).run(run) : $.run(run)
}

const update: Update = {
	ClickedRetry: ($) => $.run(RefreshPullRequests.make({})),
	// Only the list refetches while a review is queued or running.
	TickedPoll: ($) => $.run(RefreshPullRequests.make({})),
	ClickedClearFilters: ($) =>
		navigate($, { repo: undefined, author: undefined, status: undefined, q: undefined }),
	ClickedReview: ($, { reviewId }) => navigate($, { review: reviewId }),
	ClickedAuthor: ($, { author }) => navigate($, { author, review: undefined }),
	ClickedRepository: ($, { repo }) => navigate($, { repo, review: undefined }),
	// A header click: the active column flips, another starts descending; the default drops from the URL.
	ClickedSort: ($, { key }) =>
		navigate($, urlSortPatch(sortOf($.props.search), key, { sortBy: "reviewed", sortDir: "desc" })),
	ClickedLoadMore: ($) => $.evolve({ limit: Math.min($.model.limit + PAGE, MAX_ROWS) }),
	PickedRepository: ($, { value }) => navigate($, { repo: isRepositoryId(value) ? value : undefined }),
	PickedAuthor: ($, { value }) => navigate($, { author: value === ALL ? undefined : value }),
	PickedStatus: ($, { value }) => navigate($, { status: isStatus(value) ? value : undefined }),
	PickedTimeRange: ($, { patch }) => navigate($, patch),
	RejectedTimeRange: ($, { maxRangeSeconds }) =>
		$.run(ShowToast.make({ type: "error", title: rejectedRangeTitle(maxRangeSeconds), description: "" })),
	ClickedResetTimeRange: ($) =>
		navigate($, { timePreset: DEFAULT_PRESET, startTime: undefined, endTime: undefined }),
	ClickedReload: ($) => {
		const refreshVersion = $.model.refreshVersion + 1
		return $.evolve({ refreshVersion, isReloading: true }).run(
			CompletePullRequestsReloadSpin.make({ version: refreshVersion }),
		)
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ChangedSearchDraft: ($, { value }) => {
		const searchGeneration = $.model.searchGeneration + 1
		return $.evolve({ searchDraft: value, searchGeneration }).run(
			WaitPullRequestsSearchDebounce.make({ generation: searchGeneration }),
		)
	},
	ElapsedSearchDebounce: ($, { generation }) => {
		const draft = $.model.searchDraft
		return generation === $.model.searchGeneration && draftQuery(draft) !== $.props.search.q
			? navigate($, { q: draftQuery(draft) })
			: $.model
	},
	ChangedUrlQuery: ($, { q }) =>
		$.evolve({ searchDraft: syncedDraft($.model.searchDraft, q === "" ? undefined : q) }),
	DismissedReview: ($) => navigate($, { review: undefined }),
	SelectedReview: ($, { reviewId }) => navigate($, { review: reviewId }),
}

const STATUS_ENTRIES = Arr.map(Rec.toEntries(STATUS_LABELS), ([value, label]) => item(value, label))

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const pullRequestsImpl: Impl = {
	init: ($) => $.set(entryModel($.props.search)),
	update,
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf("pull-requests")),
		Subscription.make("pull-requests-url-q", $.props.search.q ?? "", (q) =>
			Stream.make(Msg.ChangedUrlQuery({ q })),
		),
		Subscription.make("pull-requests-poll", isActive(valueOf($.queries.reviews)), (active) =>
			active ? pollTicks(POLL).pipe(Stream.map(() => Msg.TickedPoll())) : Stream.empty,
		),
	],
	view: (h, model) => {
		const { search, context } = h.props
		const { queries } = h
		const window = valueOf(queries.window)
		const filters = CodeReviewFilters(h, {
			id: FRAME_ID,
			search,
			githubStatus: valueOf(queries.github),
			reviewedOnly: true,
			kind: "author",
			options: Arr.map(valueOf(queries.authors)?.authors ?? [], (row) => row.author),
			selected: search.author,
			defaultPreset: DEFAULT_PRESET,
			presets: TimeRangePickerFoldkit.LONG_RANGE_PRESET_VALUES,
			window: window?.window ?? null,
			isReloading: model.isReloading,
			isFailed: failureOf(queries.reviews) !== null,
			onPickRepository: (value) => Msg.PickedRepository({ value }),
			onPickOption: (value) => Msg.PickedAuthor({ value }),
			onPickWindow: (patch) => Msg.PickedTimeRange({ patch }),
			onRejectWindow: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
			onResetWindow: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
		})
		return CodeReviewLayout(
			h,
			{
				active: "pull-requests",
				search,
				notice: context.aiCardGate === null ? undefined : AiCardNotice(h, context.aiCardGate),
				toolbar: filters.actions,
				filters: [
					SearchBox(h, {
						id: "code-review-pull-requests-search",
						value: model.searchDraft,
						placeholder: "Search pull requests…",
						onInput: (value) => Msg.ChangedSearchDraft({ value }),
					}),
					...filters.filters,
					FilterSelect(h, {
						id: `${FRAME_ID}-status`,
						value: search.status ?? ALL,
						entries: STATUS_ENTRIES,
						ariaLabel: "Status",
						onPick: (value) => Msg.PickedStatus({ value }),
						className: "w-40",
					}),
				],
				overlay: ReviewSheet(h, {
					key: `${FRAME_ID}-review`,
					props: {
						id: `${FRAME_ID}-review`,
						orgId: context.orgId,
						reviewId: search.review ?? null,
						timeZone: context.timeZone,
						window: {
							startTime: search.startTime,
							endTime: search.endTime,
							timePreset: search.timePreset,
						},
					},
					onEmit: (event) =>
						ReviewSheetEvents.match(event, {
							Dismissed: () => Msg.DismissedReview(),
							SelectedReview: ({ reviewId }) => Msg.SelectedReview({ reviewId }),
						}),
				}),
			},
			[Content(h, model, search, queries, context.timeZone)],
		)
	},
}

export const PullRequestsPageNoDeps = PullRequestsDef.make(pullRequestsImpl)

/** The tab's reads and the sheet's, with the Commands both run. */
export const pullRequestsLayers = [
	ResolveCodeReviewWindow.layer,
	GithubStatus.layer,
	ListCodeReviewReviews.layer,
	GetCodeReviewAnalytics.layer,
	GetCodeReviewDetail.layer,
	ReadCodeReviewSheetClock.layer,
	ListCodeReviewCiRuns.layer,
	RefreshPullRequests.layer,
	...reviewSheetLayers,
] as const

export const PullRequestsPage = PullRequestsPageNoDeps.pipe(
	Component.provide([...pullRequestsLayers, ...appRequestsLayer]),
)
