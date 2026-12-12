// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review` (Analytics): props, Model, messages, reads, and the Commands that answer. */
import { CodeReviewAnalyticsQuery, GithubIntegrationStatus } from "@maple/domain/http"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Effect, Record as Rec, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { PresetValue } from "../../../kit/time-controls"
import { CodeReviewSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	type CodeReviewWindow,
	CodeReviewTag,
	GetCodeReviewAnalytics,
	ResolveCodeReviewWindow,
} from "../../../queries/code-review"
import { GithubStatus, IntegrationStatusTag } from "../../../queries/integrations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import {
	initOpportunity,
	OpportunityState,
	reviewRepositories,
	ReviewRepositoryIds,
} from "../kit/Opportunity"
import { seriesTokens } from "../kit/AnalyticsPanel"

export const AnalyticsProps = nativePageProps({ search: CodeReviewSearch })
export type AnalyticsProps = typeof AnalyticsProps.Type
export type Search = typeof CodeReviewSearch.Type

/** Reviews are slow-moving, so a month has something in it. */
export const DEFAULT_PRESET: PresetValue = "1mo"
/** The id stem of the tab's selects, picker and charts, as the Foldkit tab named them. */
export const FRAME_ID = "code-review-analytics"

export const VOLUME_LABELS = { pullRequests: "PRs reviewed", reviews: "Reviews" } as const
export const SEVERITY_LABELS = {
	all: "All severities",
	critical: "Critical",
	warn: "Warning",
	info: "Note",
} as const
/** Series names the shared palette colours by severity. */
export const SEVERITY_SERIES = { critical: "Critical", warn: "Warning", info: "Note" } as const

const THEME_TOKENS = seriesTokens(["PRs reviewed", "Reviews", ...Rec.values(SEVERITY_SERIES)])

export const ChartName = Schema.Literals(["volume", "issues"])
export type ChartName = typeof ChartName.Type

export const AnalyticsMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedClearFilters: {},
	PickedRepository: { value: Schema.String },
	PickedAuthor: { value: Schema.String },
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	PickedVolumeMetric: { value: Schema.String },
	PickedSeverity: { value: Schema.String },
	GotChartMessage: { chart: ChartName, message: Chart.Message },
	ArrivedGithub: { status: GithubIntegrationStatus },
	ClickedReviewOpportunity: {},
	SettledReviewOpportunity: { failure: Schema.NullOr(LoadFailure) },
})
export type AnalyticsMessage = typeof AnalyticsMessage.Type

/** How long Reload shows its spinner. */
export const CompleteAnalyticsReloadSpin = Command.make(
	"codeReview/CompleteAnalyticsReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), AnalyticsMessage.CompletedReloadSpin({ version })),
)

/** Try again: every Code Review read refetches. */
export class RefreshCodeReview extends Command.Service<RefreshCodeReview>()("codeReview/Refresh", {
	invalidates: () => [CodeReviewTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** `githubSetPrReviewMany`: the opportunity card turns review on for its repositories at once. */
export class ReviewLandingOpportunity extends Command.Service<ReviewLandingOpportunity>()(
	"codeReview/ReviewLandingOpportunity",
	{ args: { repositoryIds: ReviewRepositoryIds }, success: AnalyticsMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryIds }) =>
					Effect.map(reviewRepositories(api, repositoryIds), (failure) =>
						AnalyticsMessage.SettledReviewOpportunity({ failure }),
					),
		),
	)
}

/** The GitHub status read again after the opportunity's save. */
export class RefreshLandingGithub extends Command.Service<RefreshLandingGithub>()(
	"codeReview/RefreshLandingGithub",
	{ invalidates: () => [IntegrationStatusTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const AnalyticsModel = Schema.Struct({
	/** The volume chart's metric and the issues chart's severity. */
	volumeMetric: Schema.String,
	severity: Schema.String,
	volumeChart: Chart.Model,
	issuesChart: Chart.Model,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	opportunity: OpportunityState,
})
export type AnalyticsModel = typeof AnalyticsModel.Type

export const ENTRY_MODEL: AnalyticsModel = {
	volumeMetric: "pullRequests",
	severity: "all",
	volumeChart: Chart.init(),
	issuesChart: Chart.init(),
	refreshVersion: 0,
	isReloading: false,
	opportunity: initOpportunity(),
}

const windowOf = (window: AsyncResult.AsyncResult<CodeReviewWindow>) =>
	AsyncResult.isSuccess(window) ? window.value.window : null

/** The page's read, or the author list's (`author` left out); none before the window resolves. */
const analyticsArgs = (
	props: AnalyticsProps,
	window: AsyncResult.AsyncResult<CodeReviewWindow>,
	author: string | undefined,
) => {
	const resolved = windowOf(window)
	if (resolved === null) return undefined
	const query: CodeReviewAnalyticsQuery = {
		startTime: toEpochMs(resolved.startTime),
		endTime: toEpochMs(resolved.endTime),
		repositoryId: props.search.repo,
		author,
	}
	return { orgId: props.context.orgId, query }
}

export const AnalyticsDef = Html.component({
	name: "CodeReviewAnalyticsPage",
	props: AnalyticsProps,
	model: AnalyticsModel,
	message: AnalyticsMessage,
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
		github: {
			query: GithubStatus,
			args: ({ props }) => ({ orgId: props.context.orgId }),
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? AnalyticsMessage.ArrivedGithub({ status: result.value })
					: undefined,
		},
		grants: { query: ReadSessionGrants, args: ({ props }) => ({ orgId: props.context.orgId }) },
		analytics: {
			query: GetCodeReviewAnalytics,
			args: ({ props, queries }) => analyticsArgs(props, queries.window, props.search.author),
		},
		// The same read without the author: one request while none is picked.
		authors: {
			query: GetCodeReviewAnalytics,
			args: ({ props, queries }) => analyticsArgs(props, queries.window, undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

export type Queries = Parameters<Parameters<typeof AnalyticsDef.view>[0]>[0]["queries"]
export type H = Html.H<AnalyticsMessage>
