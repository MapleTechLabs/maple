// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review`: AI review analytics over a window, by repository and author. */
import { type CodeReviewAnalytics, VcsRepositoryId } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { presetSpanLabel } from "@maple/ui/lib/time-preset"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { Array as Arr, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as TimeRangePickerFoldkit from "../../../../page/kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { GetCodeReviewAnalytics, ResolveCodeReviewWindow } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ALL, CodeReviewFilters } from "../kit/Filters"
import { breadcrumbsOf, CodeReviewLayout } from "../kit/Layout"
import { AnalyticsSkeleton } from "../kit/Skeletons"
import {
	AnalyticsDef,
	AnalyticsMessage as Msg,
	type AnalyticsModel,
	CompleteAnalyticsReloadSpin,
	DEFAULT_PRESET,
	ENTRY_MODEL,
	FRAME_ID,
	type H,
	type Queries,
	RefreshCodeReview,
	type Search,
} from "./def"
import { type ChartEnv, IssuesCard, VolumeCard } from "./view-charts"
import { AuthorsCard, CategoriesCard, OutcomesCard } from "./view-lists"
import { HEADLINE_LABELS, HeadlineStrip, SECONDARY_LABELS, SecondaryStats } from "./view-stats"

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const Loading = (h: H) =>
	AnalyticsSkeleton(h, { headline: Rec.values(HEADLINE_LABELS), secondary: Rec.values(SECONDARY_LABELS) })

const isFiltered = (search: Search) => search.repo !== undefined || search.author !== undefined

const NoReviews = (h: H, search: Search) =>
	isFiltered(search)
		? FilteredEmpty(h, {
				noun: "reviews",
				description: "Widen the window or clear the filters.",
				onClear: Msg.ClickedClearFilters(),
				className: emptyFrameClass("dashed"),
			})
		: Empty(h, emptyFrameClass("dashed")).children(
				EmptyHeader(h).children(
					EmptyTitle(h).children("No reviews in this window"),
					EmptyDescription(h).children(
						"Turn on reviews for a repository in Settings, then open a pull request against it.",
					),
				),
			)

const Loaded = (
	h: H,
	model: AnalyticsModel,
	search: Search,
	analytics: CodeReviewAnalytics,
	env: ChartEnv,
) => {
	const windowLabel =
		search.startTime !== undefined ? "period" : presetSpanLabel(search.timePreset ?? DEFAULT_PRESET)
	return VStack(h, { gap: "6" }).children(
		HeadlineStrip(h, analytics.current, analytics.previous, windowLabel),
		Grid(h, { lg: 2, gap: "6" }).children(
			VolumeCard(h, model, search, analytics, env),
			IssuesCard(h, model, search, analytics, env),
		),
		h.div
			.class("grid gap-6 lg:grid-cols-3")
			.children(
				CategoriesCard(h, analytics),
				OutcomesCard(h, analytics.current, analytics),
				AuthorsCard(h, analytics, search),
			),
		SecondaryStats(h, analytics.current),
	)
}

const Content = (h: H, model: AnalyticsModel, search: Search, queries: Queries, timeZone: string) => {
	const failure = failureOf(queries.analytics)
	if (failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load review analytics",
			onRetry: Msg.ClickedRetry(),
		})
	const analytics = valueOf(queries.analytics)
	if (analytics === null) return Loading(h)
	if (analytics.current.reviews === 0 && analytics.current.findings === 0) return NoReviews(h, search)
	const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
	const window = valueOf(queries.window)
	if (theme === null || window === null) return Loading(h)
	return Loaded(h, model, search, analytics, { theme, nowMs: window.nowMs, timeZone })
}

const isRepositoryId = Schema.is(VcsRepositoryId)

const searchHref = (search: Search) => hrefOf(AppRoute.CodeReview({ search }))
const navigate = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const analyticsImpl: Parameters<typeof AnalyticsDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: {
		ClickedRetry: ($) => $.run(RefreshCodeReview.make({})),
		ClickedClearFilters: ($) =>
			$.run(navigate({ ...$.props.search, repo: undefined, author: undefined })),
		PickedRepository: ($, { value }) =>
			$.run(navigate({ ...$.props.search, repo: isRepositoryId(value) ? value : undefined })),
		PickedAuthor: ($, { value }) =>
			$.run(navigate({ ...$.props.search, author: value === ALL ? undefined : value })),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClickedResetTimeRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					timePreset: DEFAULT_PRESET,
					startTime: undefined,
					endTime: undefined,
				}),
			),
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true }).run(
				CompleteAnalyticsReloadSpin.make({ version: refreshVersion }),
			)
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		PickedVolumeMetric: ($, { value }) => $.evolve({ volumeMetric: value }),
		PickedSeverity: ($, { value }) => $.evolve({ severity: value }),
		GotChartMessage: ($, { chart, message }) =>
			chart === "volume"
				? $.evolve({ volumeChart: Chart.update($.model.volumeChart, message).model })
				: $.evolve({ issuesChart: Chart.update($.model.issuesChart, message).model }),
	},
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("analytics"))],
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
			isFailed: failureOf(queries.analytics) !== null,
			onPickRepository: (value) => Msg.PickedRepository({ value }),
			onPickOption: (value) => Msg.PickedAuthor({ value }),
			onPickWindow: (patch) => Msg.PickedTimeRange({ patch }),
			onRejectWindow: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
			onResetWindow: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
		})
		return h.div
			.class("contents")
			.children(
				CodeReviewLayout(
					h,
					{ active: "analytics", search, toolbar: filters.actions, filters: filters.filters },
					[Content(h, model, search, queries, context.timeZone)],
				),
			)
	},
}

export const AnalyticsPageNoDeps = AnalyticsDef.make(analyticsImpl)

export const AnalyticsPage = AnalyticsPageNoDeps.pipe(
	Component.provide([
		ResolveCodeReviewWindow.layer,
		GithubStatus.layer,
		GetCodeReviewAnalytics.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshCodeReview.layer,
		...appRequestsLayer,
	]),
)
