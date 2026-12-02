// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/issues`: every issue the reviewer filed in a window, searchable and filterable. */
import {
	PrReviewCategory,
	PrReviewFindingStatus,
	PrReviewSeverity,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Component, Subscription } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { Array as Arr, Option, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	CATEGORY_LABELS,
	FINDING_STATUS_LABELS,
	SEVERITY_LABELS,
} from "../../../../page/code-review/kit/code-review-format"
import { draftQuery, syncedDraft } from "../../../../page/code-review/kit/search"
import * as TimeRangePickerFoldkit from "../../../../page/kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import {
	GetCodeReviewAnalytics,
	ListCodeReviewFindings,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import {
	GetCodeReviewDetail,
	ListCodeReviewCiRuns,
	ReadCodeReviewSheetClock,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { RefreshCodeReview } from "../analytics/def"
import { ALL, CodeReviewFilters, FilterSelect, item } from "../kit/Filters"
import { breadcrumbsOf, CodeReviewLayout } from "../kit/Layout"
import { FindingsListSkeleton } from "../kit/ListSkeletons"
import { SearchBox } from "../kit/Parts"
import { ReviewSheet, reviewSheetLayers } from "../sheet/ReviewSheet"
import { ReviewSheetEvents } from "../sheet/def"
import {
	CompleteIssuesReloadSpin,
	DEFAULT_PRESET,
	entryModel,
	type FilterKey,
	FRAME_ID,
	type H,
	IssuesDef,
	IssuesMessage as Msg,
	type IssuesModel,
	MAX_ROWS,
	PAGE,
	type Queries,
	type Search,
	WaitIssuesSearchDebounce,
} from "./def"
import { FindingsList } from "./view-list"

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const FILTERS: ReadonlyArray<{
	filter: FilterKey
	label: string
	allLabel: string
	options: ReadonlyArray<readonly [string, string]>
}> = [
	{
		filter: "severity",
		label: "Severity",
		allLabel: "All severities",
		options: Arr.map(PrReviewSeverity.literals, (value) => [value, SEVERITY_LABELS[value]] as const),
	},
	{
		filter: "category",
		label: "Category",
		allLabel: "All categories",
		options: Arr.map(PrReviewCategory.literals, (value) => [value, CATEGORY_LABELS[value]] as const),
	},
	{
		filter: "state",
		label: "State",
		allLabel: "All states",
		options: Arr.map(
			PrReviewFindingStatus.literals,
			(value) => [value, FINDING_STATUS_LABELS[value]] as const,
		),
	},
]

/** Only a listed option reaches the URL; "all" clears it. */
const filterPatch = (filter: FilterKey, value: string): Partial<Search> => {
	switch (filter) {
		case "severity":
			return {
				severity: Option.getOrUndefined(Arr.findFirst(PrReviewSeverity.literals, (l) => l === value)),
			}
		case "category":
			return {
				category: Option.getOrUndefined(Arr.findFirst(PrReviewCategory.literals, (l) => l === value)),
			}
		case "state":
			return {
				state: Option.getOrUndefined(
					Arr.findFirst(PrReviewFindingStatus.literals, (l) => l === value),
				),
			}
	}
}

const isFiltered = (search: Search) =>
	search.repo !== undefined ||
	search.author !== undefined ||
	search.severity !== undefined ||
	search.category !== undefined ||
	search.state !== undefined ||
	search.q !== undefined

const Content = (h: H, model: IssuesModel, search: Search, queries: Queries, timeZone: string) => {
	const failure = failureOf(queries.findings)
	if (failure !== null)
		return ErrorState(h, { failure, title: "Couldn't load issues", onRetry: Msg.ClickedRetry() })
	const response = valueOf(queries.findings)
	if (response === null) return FindingsListSkeleton(h)
	if (response.findings.length === 0)
		return isFiltered(search)
			? FilteredEmpty(h, {
					noun: "issues",
					onClear: Msg.ClickedClearFilters(),
					className: emptyFrameClass("dashed"),
				})
			: Empty(h, emptyFrameClass("dashed")).children(
					EmptyHeader(h).children(
						EmptyTitle(h).children("No issues in this window"),
						EmptyDescription(h).children(
							"Issues the reviewer posts on pull requests are listed here.",
						),
					),
				)
	return VStack(h, { gap: "3" }).children(
		FindingsList(h, response.findings, {
			selected: search.review,
			nowMs: valueOf(queries.window)?.nowMs ?? 0,
			timeZone,
		}),
		response.nextCursor === null
			? null
			: ListFooter(h, {
					shown: response.findings.length,
					noun: "issues",
					hasMore: model.limit < MAX_ROWS,
					isCapped: model.limit >= MAX_ROWS,
					isLoading: queries.findings.waiting,
					onLoadMore: Msg.ClickedLoadMore(),
				}),
	)
}

const isRepositoryId = Schema.is(VcsRepositoryId)
const searchHref = (search: Search) => hrefOf(AppRoute.CodeReviewIssues({ search }))
const go = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

type Impl = Parameters<typeof IssuesDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRetry: unknown }>
type Step = Parameters<Update["ClickedRetry"]>[0]

/** A new URL; any change but the open review starts the list over at one page. */
const navigate = ($: Step, patch: Partial<Search>) => {
	const isFilter = Arr.some(Rec.keys<string, unknown>(patch), (key) => key !== "review")
	const run = go({ ...$.props.search, ...patch })
	return isFilter ? $.evolve({ limit: PAGE }).run(run) : $.run(run)
}

const update: Update = {
	ClickedRetry: ($) => $.run(RefreshCodeReview.make({})),
	ClickedClearFilters: ($) =>
		navigate($, {
			repo: undefined,
			author: undefined,
			severity: undefined,
			category: undefined,
			state: undefined,
			q: undefined,
		}),
	ClickedFinding: ($, { reviewId }) => navigate($, { review: reviewId }),
	ClickedLoadMore: ($) => $.evolve({ limit: Math.min($.model.limit + PAGE, MAX_ROWS) }),
	PickedRepository: ($, { value }) => navigate($, { repo: isRepositoryId(value) ? value : undefined }),
	PickedAuthor: ($, { value }) => navigate($, { author: value === ALL ? undefined : value }),
	PickedFilter: ($, { filter, value }) => navigate($, filterPatch(filter, value)),
	PickedTimeRange: ($, { patch }) => navigate($, patch),
	RejectedTimeRange: ($, { maxRangeSeconds }) =>
		$.run(ShowToast.make({ type: "error", title: rejectedRangeTitle(maxRangeSeconds), description: "" })),
	ClickedResetTimeRange: ($) =>
		navigate($, { timePreset: DEFAULT_PRESET, startTime: undefined, endTime: undefined }),
	ClickedReload: ($) => {
		const refreshVersion = $.model.refreshVersion + 1
		return $.evolve({ refreshVersion, isReloading: true }).run(
			CompleteIssuesReloadSpin.make({ version: refreshVersion }),
		)
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	ChangedSearchDraft: ($, { value }) => {
		const searchGeneration = $.model.searchGeneration + 1
		return $.evolve({ searchDraft: value, searchGeneration }).run(
			WaitIssuesSearchDebounce.make({ generation: searchGeneration }),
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

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const issuesImpl: Impl = {
	init: ($) => $.set(entryModel($.props.search)),
	update,
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf("issues")),
		Subscription.make("issues-url-q", $.props.search.q ?? "", (q) =>
			Stream.make(Msg.ChangedUrlQuery({ q })),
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
			isFailed: failureOf(queries.findings) !== null,
			onPickRepository: (value) => Msg.PickedRepository({ value }),
			onPickOption: (value) => Msg.PickedAuthor({ value }),
			onPickWindow: (patch) => Msg.PickedTimeRange({ patch }),
			onRejectWindow: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
			onResetWindow: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
		})
		const selects = Arr.map(FILTERS, ({ filter, label, allLabel, options }) =>
			FilterSelect(h, {
				id: `${FRAME_ID}-${filter}`,
				value:
					(filter === "state"
						? search.state
						: filter === "severity"
							? search.severity
							: search.category) ?? ALL,
				entries: [item(ALL, allLabel), ...Arr.map(options, ([value, text]) => item(value, text))],
				ariaLabel: label,
				onPick: (value) => Msg.PickedFilter({ filter, value }),
				// Narrow enough that search and all six filters share one row on a laptop screen.
				className: "w-36",
			}),
		)
		return CodeReviewLayout(
			h,
			{
				active: "issues",
				search,
				toolbar: filters.actions,
				filters: [
					SearchBox(h, {
						id: "code-review-issues-search",
						value: model.searchDraft,
						placeholder: "Search issues…",
						onInput: (value) => Msg.ChangedSearchDraft({ value }),
					}),
					...filters.filters,
					...selects,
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

export const IssuesPageNoDeps = IssuesDef.make(issuesImpl)

/** The tab's reads and the sheet's, with the Commands both run. */
export const issuesLayers = [
	ResolveCodeReviewWindow.layer,
	GithubStatus.layer,
	ListCodeReviewFindings.layer,
	GetCodeReviewAnalytics.layer,
	GetCodeReviewDetail.layer,
	ReadCodeReviewSheetClock.layer,
	ListCodeReviewCiRuns.layer,
	RefreshCodeReview.layer,
	...reviewSheetLayers,
] as const

export const IssuesPage = IssuesPageNoDeps.pipe(Component.provide([...issuesLayers, ...appRequestsLayer]))
