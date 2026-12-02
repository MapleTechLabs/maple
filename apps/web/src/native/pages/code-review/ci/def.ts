// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/ci`: props, Model, messages, reads, and the Commands that answer. */
import { CodeReviewCiQuery, CodeReviewCiRunsQuery } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"
import * as Chart from "@maple/views/charts/chart"
import { encodeJson } from "@maple/views/data/request-key"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Array as Arr, Effect, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { PresetValue } from "../../../../page/kit/time-controls"
import { CodeReviewCiSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	type CodeReviewWindow,
	GetCodeReviewCiAnalytics,
	ListCodeReviewCiRuns,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { seriesTokens } from "../kit/AnalyticsPanel"

export const CiProps = nativePageProps({ search: CodeReviewCiSearch })
export type CiProps = typeof CiProps.Type
export type Search = typeof CodeReviewCiSearch.Type

/** A week, since CI runs many times a day. */
export const DEFAULT_PRESET: PresetValue = "1w"
/** The id stem of the tab's selects, picker and charts, as the Foldkit tab named them. */
export const FRAME_ID = "code-review-ci"
export const RUNS_PAGE = 50

/** Series names the shared palette colours as run results. */
export const RESULT_SERIES = { succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled" } as const

const THEME_TOKENS = [...seriesTokens([...Rec.values(RESULT_SERIES), "p50", "p95"]), ...AREA_CHART_TOKENS]

export const ChartName = Schema.Literals(["runs", "duration"])
export type ChartName = typeof ChartName.Type

export const CiMessage = UiSchema.TaggedEnum({
	/** Try again on the analytics, or on one runs page: the read it names. */
	ClickedRetry: { query: CodeReviewCiQuery },
	ClickedRetryRuns: { query: CodeReviewCiRunsQuery },
	/** `filter`: the runs filter's key the cursor belongs to. */
	ClickedMoreRuns: { cursor: Schema.String, filter: Schema.String },
	ClickedClearFilters: {},
	ClickedClearRunFilters: {},
	ClickedClearBranch: {},
	ClickedWorkflow: { pipeline: Schema.String },
	ClickedBranch: { branch: Schema.String },
	ClickedTraceLink: { url: Schema.String },
	PickedRepository: { value: Schema.String },
	PickedWorkflow: { value: Schema.String },
	PickedResult: { value: Schema.String },
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	GotChartMessage: { chart: ChartName, message: Chart.Message },
})
export type CiMessage = typeof CiMessage.Type

/** How long Reload shows its spinner. */
export const CompleteCiReloadSpin = Command.make(
	"codeReview/CompleteCiReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), CiMessage.CompletedReloadSpin({ version })),
)

/** Try again on the analytics: that read alone, as the Foldkit tab refreshed it. */
export class RetryCiAnalytics extends Command.Service<RetryCiAnalytics>()("codeReview/RetryCiAnalytics", {
	args: GetCodeReviewCiAnalytics.args,
	invalidates: (args) => [GetCodeReviewCiAnalytics.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on a runs page: that page alone. */
export class RetryCiRunsPage extends Command.Service<RetryCiRunsPage>()("codeReview/RetryCiRunsPage", {
	args: ListCodeReviewCiRuns.args,
	invalidates: (args) => [ListCodeReviewCiRuns.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CiModel = Schema.Struct({
	/** Cursors "More runs" followed, for the runs filter they were followed under. */
	cursors: Schema.Array(Schema.String),
	cursorsFilter: Schema.String,
	runsChart: Chart.Model,
	durationChart: Chart.Model,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type CiModel = typeof CiModel.Type

export const ENTRY_MODEL: CiModel = {
	cursors: [],
	cursorsFilter: "",
	runsChart: Chart.init(),
	durationChart: Chart.init(),
	refreshVersion: 0,
	isReloading: false,
}

const epochOf = (window: AsyncResult.AsyncResult<CodeReviewWindow>) =>
	AsyncResult.isSuccess(window)
		? {
				startTime: toEpochMs(window.value.window.startTime),
				endTime: toEpochMs(window.value.window.endTime),
			}
		: null

/** The page's analytics read, or the workflow list's (`pipeline` left out). */
export const analyticsArgs = (
	props: CiProps,
	window: AsyncResult.AsyncResult<CodeReviewWindow>,
	pipeline: string | undefined,
) => {
	const epoch = epochOf(window)
	if (epoch === null) return undefined
	const query: CodeReviewCiQuery = { ...epoch, repositoryId: props.search.repo, pipeline }
	return { orgId: props.context.orgId, query }
}

/** The runs list's filter; a new one starts the list over at its first page. */
export const runsFilterOf = (search: Search, window: AsyncResult.AsyncResult<CodeReviewWindow>) => {
	const epoch = epochOf(window)
	return epoch === null
		? null
		: {
				...epoch,
				repositoryId: search.repo,
				pipeline: search.pipeline,
				branch: search.branch,
				result: search.result,
			}
}

export const filterKeyOf = (filter: ReturnType<typeof runsFilterOf>) =>
	filter === null ? "" : encodeJson(filter)

/** The runs page under `cursor` (`null` is the first). */
export const runsArgs = (
	orgId: string,
	filter: NonNullable<ReturnType<typeof runsFilterOf>>,
	cursor: string | null,
) => {
	const query: CodeReviewCiRunsQuery =
		cursor === null ? { ...filter, limit: RUNS_PAGE } : { ...filter, limit: RUNS_PAGE, cursor }
	return { orgId, query }
}

export const CiDef = Html.component({
	name: "CodeReviewCiPage",
	props: CiProps,
	model: CiModel,
	message: CiMessage,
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
		analytics: {
			query: GetCodeReviewCiAnalytics,
			args: ({ props, queries }) => analyticsArgs(props, queries.window, props.search.pipeline),
		},
		// The same read without the workflow: one request while none is picked.
		pipelines: {
			query: GetCodeReviewCiAnalytics,
			args: ({ props, queries }) => analyticsArgs(props, queries.window, undefined),
		},
		/** The first page once the analytics show runs, then each followed cursor. */
		runs: {
			queryMany: ListCodeReviewCiRuns,
			args: ({ props, model, queries }) => {
				const analytics = queries.analytics
				if (!AsyncResult.isSuccess(analytics)) return []
				if (analytics.value.current.runs === 0 && analytics.value.pipelines.length === 0) return []
				const filter = runsFilterOf(props.search, queries.window)
				if (filter === null) return []
				const cursors = model.cursorsFilter === filterKeyOf(filter) ? model.cursors : []
				return Arr.map([null, ...cursors], (cursor) => runsArgs(props.context.orgId, filter, cursor))
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export type Queries = Parameters<Parameters<typeof CiDef.view>[0]>[0]["queries"]
export type H = Html.H<CiMessage>
