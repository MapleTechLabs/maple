// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/ci`: CI runs over a window, by repository, workflow, branch and result. */
import { CiRunResult, type CodeReviewCiAnalytics, VcsRepositoryId } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { presetSpanLabel } from "@maple/ui/lib/time-preset"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { Array as Arr, Order, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { CI_RESULT_LABELS } from "../../../../page/code-review/kit/ci-format"
import * as TimeRangePickerFoldkit from "../../../../page/kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { ListEmpty } from "../../../kit/ListEmpty"
import { SectionHeading } from "../../../kit/SectionHeading"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	GetCodeReviewCiAnalytics,
	ListCodeReviewCiRuns,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { CiSkeleton } from "../kit/CiSkeletons"
import { ALL, CodeReviewFilters, FilterSelect, item } from "../kit/Filters"
import { breadcrumbsOf, CodeReviewLayout } from "../kit/Layout"
import {
	analyticsArgs,
	CiDef,
	CiMessage as Msg,
	type CiModel,
	type CiProps,
	CompleteCiReloadSpin,
	DEFAULT_PRESET,
	ENTRY_MODEL,
	filterKeyOf,
	FRAME_ID,
	type H,
	type Queries,
	RetryCiAnalytics,
	RetryCiRunsPage,
	runsFilterOf,
	type Search,
} from "./def"
import { RunsList } from "./view-runs"
import { CI_HEADLINE_LABELS, type ChartEnv, ChartsRow, HeadlineStrip } from "./view-stats"
import { JobsTable, WorkflowsTable } from "./view-tables"

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const RESULT_ENTRIES = [
	item(ALL, "All results"),
	...Arr.map(Rec.toEntries(CI_RESULT_LABELS), ([value, label]) => item(value, label)),
]

const Loading = (h: H) => CiSkeleton(h, Rec.values(CI_HEADLINE_LABELS))

/** The on-ramp for an org without CI traces. */
const NoCiRuns = (h: H) =>
	ListEmpty(h, {
		icon: "BranchForkIcon",
		title: "No CI runs yet",
		description: [
			"CI runs come from the GitHub integration: with CI traces on, every GitHub Actions run of a connected repository becomes a trace, and its workflows, jobs and failures show up here.",
		],
		actions: [
			LinkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } })),
				},
				["Open the GitHub integration"],
			),
		],
		docs: "github",
		frame: "dashed",
	})

const RunsActions = (h: H, search: Search) =>
	HStack(h, { gap: "2", wrap: true }).children(
		search.branch === undefined
			? null
			: Button(h, { variant: "outline", size: "sm" }, [
					h.span.class("max-w-40 truncate font-mono").children(search.branch),
					Icon(h, "XmarkIcon"),
				])
					.attr("aria-label", `Clear branch ${search.branch}`)
					.on("click", Msg.ClickedClearBranch()),
		FilterSelect(h, {
			id: `${FRAME_ID}-result`,
			value: search.result ?? ALL,
			entries: RESULT_ENTRIES,
			ariaLabel: "Result",
			onPick: (value) => Msg.PickedResult({ value }),
			className: "w-36",
		}),
	)

const Loaded = (
	h: H,
	model: CiModel,
	search: Search,
	analytics: CodeReviewCiAnalytics,
	runs: Queries["runs"],
	filter: string,
	env: ChartEnv,
) => {
	const windowLabel =
		search.startTime !== undefined ? "period" : presetSpanLabel(search.timePreset ?? DEFAULT_PRESET)
	const time = { nowMs: env.nowMs, timeZone: env.timeZone }
	return VStack(h, { gap: "6" }).children(
		VStack(h, { gap: "6" }).children(
			HeadlineStrip(h, analytics.current, analytics.previous, windowLabel),
			ChartsRow(h, model, analytics, env),
			WorkflowsTable(h, analytics.pipelines, search.pipeline, time),
			JobsTable(h, analytics.jobs),
		),
		VStack(h, { gap: "3", as: "section" }).children(
			HStack(h, { justify: "between", wrap: true, className: "gap-x-3 gap-y-2" }).children(
				SectionHeading(h, { title: "Runs" }),
				RunsActions(h, search),
			),
			RunsList(h, runs, {
				time,
				canClear: search.branch !== undefined || search.result !== undefined,
				filter,
			}),
		),
	)
}

const NoRuns = (h: H, search: Search, queries: Queries) => {
	const filtered = search.repo !== undefined || search.pipeline !== undefined
	const github = valueOf(queries.github)
	const ciTracesOn = github !== null && github.connected && github.ciTracesEnabled
	if (!filtered && !ciTracesOn) return NoCiRuns(h)
	if (filtered)
		return FilteredEmpty(h, {
			noun: "CI runs",
			description: "Widen the window or clear the filters.",
			onClear: Msg.ClickedClearFilters(),
			className: emptyFrameClass("dashed"),
		})
	return Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children("No CI runs in this window"),
			EmptyDescription(h).children("No GitHub Actions run finished in this window. Widen the window."),
		),
	)
}

const Content = (h: H, model: CiModel, props: CiProps, queries: Queries) => {
	const { search } = props
	const failure = failureOf(queries.analytics)
	const args = analyticsArgs(props, queries.window, search.pipeline)
	if (failure !== null && args !== undefined)
		return ErrorState(h, {
			failure,
			title: "Couldn't load CI analytics",
			onRetry: Msg.ClickedRetry({ query: args.query }),
		})
	const analytics = valueOf(queries.analytics)
	if (analytics === null) return Loading(h)
	if (analytics.current.runs === 0 && analytics.pipelines.length === 0) return NoRuns(h, search, queries)
	const theme = AsyncResult.isSuccess(queries.chartRuntime) ? valueOf(queries.themeColors) : null
	const window = valueOf(queries.window)
	if (theme === null || window === null) return Loading(h)
	const filter = filterKeyOf(runsFilterOf(search, queries.window))
	return Loaded(h, model, search, analytics, queries.runs, filter, {
		theme,
		nowMs: window.nowMs,
		timeZone: props.context.timeZone,
	})
}

const isRepositoryId = Schema.is(VcsRepositoryId)
const isRunResult = Schema.is(CiRunResult)

const searchHref = (search: Search) => hrefOf(AppRoute.CodeReviewCi({ search }))

type Impl = Parameters<typeof CiDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRetry: unknown }>
type Step = Parameters<Update["ClickedRetry"]>[0]

const navigate = ($: Step, patch: Partial<Search>) =>
	$.run(Navigate.make({ url: searchHref({ ...$.props.search, ...patch }), isReplace: false }))

const update: Update = {
	ClickedRetry: ($, { query }) => $.run(RetryCiAnalytics.make({ orgId: $.props.context.orgId, query })),
	ClickedRetryRuns: ($, { query }) => $.run(RetryCiRunsPage.make({ orgId: $.props.context.orgId, query })),
	ClickedMoreRuns: ($, { cursor, filter }) =>
		$.model.cursorsFilter !== filter
			? $.evolve({ cursors: [cursor], cursorsFilter: filter })
			: $.model.cursors.includes(cursor)
				? $.model
				: $.evolve({ cursors: [...$.model.cursors, cursor] }),
	ClickedClearFilters: ($) => navigate($, { repo: undefined, pipeline: undefined }),
	ClickedClearRunFilters: ($) => navigate($, { branch: undefined, result: undefined }),
	ClickedClearBranch: ($) => navigate($, { branch: undefined }),
	// A second click on the selected workflow clears it.
	ClickedWorkflow: ($, { pipeline }) =>
		navigate($, { pipeline: pipeline === $.props.search.pipeline ? undefined : pipeline }),
	ClickedBranch: ($, { branch }) => navigate($, { branch }),
	ClickedTraceLink: ($, { url }) => $.run(Navigate.make({ url, isReplace: false })),
	PickedRepository: ($, { value }) => navigate($, { repo: isRepositoryId(value) ? value : undefined }),
	PickedWorkflow: ($, { value }) => navigate($, { pipeline: value === ALL ? undefined : value }),
	PickedResult: ($, { value }) => navigate($, { result: isRunResult(value) ? value : undefined }),
	PickedTimeRange: ($, { patch }) => navigate($, patch),
	RejectedTimeRange: ($, { maxRangeSeconds }) =>
		$.run(ShowToast.make({ type: "error", title: rejectedRangeTitle(maxRangeSeconds), description: "" })),
	ClickedResetTimeRange: ($) =>
		navigate($, { timePreset: DEFAULT_PRESET, startTime: undefined, endTime: undefined }),
	ClickedReload: ($) => {
		const refreshVersion = $.model.refreshVersion + 1
		return $.evolve({ refreshVersion, isReloading: true }).run(
			CompleteCiReloadSpin.make({ version: refreshVersion }),
		)
	},
	CompletedReloadSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	GotChartMessage: ($, { chart, message }) =>
		chart === "runs"
			? $.evolve({ runsChart: Chart.update($.model.runsChart, message).model })
			: $.evolve({ durationChart: Chart.update($.model.durationChart, message).model }),
}

const pipelinesOf = (analytics: CodeReviewCiAnalytics | null): ReadonlyArray<string> =>
	analytics === null
		? []
		: Arr.sort([...new Set(Arr.map(analytics.pipelines, (row) => row.pipeline))], Order.String)

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const ciImpl: Impl = {
	init: ($) => $.set(ENTRY_MODEL),
	update,
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("ci"))],
	view: (h, model) => {
		const { search } = h.props
		const { queries } = h
		const filters = CodeReviewFilters(h, {
			id: FRAME_ID,
			search,
			githubStatus: valueOf(queries.github),
			reviewedOnly: false,
			kind: "workflow",
			options: pipelinesOf(valueOf(queries.pipelines)),
			selected: search.pipeline,
			defaultPreset: DEFAULT_PRESET,
			presets: TimeRangePickerFoldkit.LONG_RANGE_PRESET_VALUES,
			window: valueOf(queries.window)?.window ?? null,
			isReloading: model.isReloading,
			isFailed: failureOf(queries.analytics) !== null,
			onPickRepository: (value) => Msg.PickedRepository({ value }),
			onPickOption: (value) => Msg.PickedWorkflow({ value }),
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
					{ active: "ci", search, toolbar: filters.actions, filters: filters.filters },
					[Content(h, model, h.props, queries)],
				),
			)
	},
}

export const CiPageNoDeps = CiDef.make(ciImpl)

/** The tab's reads and the Commands it runs. */
export const ciLayers = [
	ResolveCodeReviewWindow.layer,
	GithubStatus.layer,
	GetCodeReviewCiAnalytics.layer,
	ListCodeReviewCiRuns.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RetryCiAnalytics.layer,
	RetryCiRunsPage.layer,
] as const

export const CiPage = CiPageNoDeps.pipe(Component.provide([...ciLayers, ...appRequestsLayer]))
