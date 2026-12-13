// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review`: AI review analytics over a window, by repository and author. */
import type { AiCardGate } from "@maple/domain/billing"
import { type CodeReviewAnalytics, type GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import { Component } from "effect/ui"
import { presetSpanLabel } from "@maple/ui/lib/time-preset"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { Number as Num, Array as Arr, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as TimeRangePickerModel from "../../../kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { GetCodeReviewAnalytics, ResolveCodeReviewWindow } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { canManage } from "../settings/model"
import { OpportunityCard, opportunityOf, TrackCodeReview } from "../kit/Opportunity"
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
	RefreshLandingGithub,
	ReviewLandingOpportunity,
	type Search,
} from "./def"
import { type ChartEnv, IssuesCard, VolumeCard } from "./view-charts"
import { AuthorsCard, CategoriesCard, OutcomesCard } from "./view-lists"
import { HEADLINE_LABELS, HeadlineStrip, SECONDARY_LABELS, SecondaryStats } from "./view-stats"
import { successValueOf as valueOf } from "../../../queries/result"
import { isUnexpectedError } from "@maple/web-data/lib/error-messages"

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

/** No reviews: the filters to clear, GitHub to connect, or repositories to choose (the card covers the rest). */
const NoReviews = (h: H, search: Search, status: GithubIntegrationStatus | null) => {
	if (isFiltered(search))
		return FilteredEmpty(h, {
			noun: "reviews",
			description: "Widen the window or clear the filters.",
			onClear: Msg.ClickedClearFilters(),
			className: emptyFrameClass("dashed"),
		})
	if (opportunityOf(status) !== null) return false
	if (status !== null && !status.connected)
		return Empty(h, emptyFrameClass("dashed")).children(
			EmptyHeader(h).children(
				EmptyTitle(h).children("Connect GitHub to review pull requests"),
				EmptyDescription(h).children(
					"Maple reviews pull requests through its GitHub App. Install it on the repositories you want reviewed.",
				),
			),
			EmptyContent(h).children(
				LinkButton(
					h,
					{ size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })) },
					["Connect GitHub"],
				),
			),
		)
	return Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children("No reviews in this window"),
			EmptyDescription(h).children(
				"Turn on reviews for a repository in Settings, then open a pull request against it.",
			),
		),
		status !== null &&
			EmptyContent(h).children(
				LinkButton(
					h,
					{ size: "sm", variant: "outline", href: hrefOf(AppRoute.CodeReviewSettings()) },
					["Choose repositories"],
				),
			),
	)
}

/** The opportunity card over the page's content, while some repositories open pull requests unreviewed. */
const Opportunity = (h: H, model: AnalyticsModel, queries: Queries, aiCardGate: AiCardGate | null) => {
	const opportunity = opportunityOf(valueOf(queries.github))
	return (
		opportunity !== null &&
		OpportunityCard(h, {
			opportunity,
			state: model.opportunity,
			aiCardGate,
			canEdit: canManage(queries),
			onReview: Msg.ClickedReviewOpportunity(),
		})
	)
}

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
	if (analytics.current.reviews === 0 && analytics.current.findings === 0)
		return NoReviews(h, search, valueOf(queries.github))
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
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true }).run(
				CompleteAnalyticsReloadSpin.make({ version: refreshVersion }),
			)
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		PickedVolumeMetric: ($, { value }) => $.evolve({ volumeMetric: value }),
		PickedSeverity: ($, { value }) => $.evolve({ severity: value }),
		ArrivedGithub: ($, { status }) => {
			const card = $.model.opportunity
			const opportunity = opportunityOf(status)
			const next = $.evolve({
				opportunity: {
					...card,
					// The re-read after a bulk save settles the card.
					phase: card.phase === "saved" ? "idle" : card.phase,
					isShown: card.isShown || opportunity !== null,
				},
			})
			return card.isShown || opportunity === null
				? next
				: next.run(
						TrackCodeReview.make({
							event: "code_review_opportunity_shown",
							props: {
								surface: "landing",
								repos: opportunity.repositoryIds.length,
								pull_requests: opportunity.pullRequests,
							},
						}),
					)
		},
		ClickedReviewOpportunity: ($) => {
			const opportunity = opportunityOf(valueOf($.queries.github))
			const { phase } = $.model.opportunity
			if (opportunity === null || phase === "saving" || phase === "saved" || !canManage($.queries))
				return $.model
			return $.evolve({ opportunity: { ...$.model.opportunity, phase: "saving", error: null } }).run(
				ReviewLandingOpportunity.make({ repositoryIds: [...opportunity.repositoryIds] }),
			)
		},
		SettledReviewOpportunity: ($, { failure }) =>
			failure === null
				? $.evolve({ opportunity: { ...$.model.opportunity, phase: "saved", error: null } }).run(
						RefreshLandingGithub.make({}),
					)
				: $.evolve({
						opportunity: {
							...$.model.opportunity,
							phase: "failed",
							error: isUnexpectedError(failure) ? null : failure.message,
						},
					}),
		GotChartMessage: ($, { chart, message }) =>
			chart === "volume"
				? $.evolve({ volumeChart: Chart.update($.model.volumeChart, message) })
				: $.evolve({ issuesChart: Chart.update($.model.issuesChart, message) }),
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
			presets: TimeRangePickerModel.LONG_RANGE_PRESET_VALUES,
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
		return h.div.class("contents").children(
			CodeReviewLayout(
				h,
				{ active: "analytics", search, toolbar: filters.actions, filters: filters.filters },
				[
					// `contents`: the card and the content stay the page's own items, spaced by its gap.
					h.div
						.class("contents")
						.children(
							Opportunity(h, model, queries, context.aiCardGate),
							Content(h, model, search, queries, context.timeZone),
						),
				],
			),
		)
	},
}

export const AnalyticsPageNoDeps = AnalyticsDef.make(analyticsImpl)

export const AnalyticsPage = AnalyticsPageNoDeps.pipe(
	Component.provide([
		ResolveCodeReviewWindow.layer,
		GithubStatus.layer,
		ReadSessionGrants.layer,
		GetCodeReviewAnalytics.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshCodeReview.layer,
		ReviewLandingOpportunity.layer,
		RefreshLandingGithub.layer,
		TrackCodeReview.layer,
		...appRequestsLayer,
	]),
)
