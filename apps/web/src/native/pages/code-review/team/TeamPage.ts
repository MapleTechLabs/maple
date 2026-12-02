// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/code-review/team`: how the team ships, by person, with a year of activity. */
import { type CodeReviewTeam, type GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { emptyFrameClass } from "@maple/views/ui/empty.helpers"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as TimeRangePickerFoldkit from "../../../../page/kit/time-range-picker"
import { AppRoute, hrefOf } from "../../../../route"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { ListEmpty } from "../../../kit/ListEmpty"
import { rejectedRangeTitle } from "../../../kit/TimeRangePicker"
import { GetCodeReviewTeam, ResolveCodeReviewWindow } from "../../../queries/code-review"
import { GithubStatus } from "../../../queries/integrations"
import { RefreshCodeReview } from "../analytics/def"
import { CodeReviewFilters } from "../kit/Filters"
import { breadcrumbsOf, CodeReviewLayout } from "../kit/Layout"
import {
	CompleteTeamReloadSpin,
	DEFAULT_PRESET,
	ENTRY_MODEL,
	FRAME_ID,
	type H,
	type Queries,
	type Search,
	TeamDef,
	TeamMessage as Msg,
} from "./def"
import { DEFAULT_SORT, sortOf } from "./derive"
import { ActivityPanel } from "./view-activity"
import { Scorecard, TeamSkeleton } from "./view-scorecard"
import { HeadlineStrip, Highlights } from "./view-stats"

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** The on-ramp for an org with neither reviews nor CI runs. */
const NoTeamData = (h: H) =>
	ListEmpty(h, {
		icon: "UsersIcon",
		title: "No team activity yet",
		description: [
			"The team view reads pull request reviews and CI runs from the GitHub integration: turn on reviews for a repository, or CI traces, and everyone who opens pull requests or pushes shows up here.",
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

const NoMembers = (h: H, search: Search, team: CodeReviewTeam) => {
	if (search.repo === undefined && team.totals.runnerMs === 0) return NoTeamData(h)
	if (search.repo !== undefined)
		return FilteredEmpty(h, {
			noun: "team members",
			description: "Widen the window or clear the filter.",
			onClear: Msg.ClickedClearFilters(),
			className: emptyFrameClass("dashed"),
		})
	return Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children("Nobody in this window"),
			EmptyDescription(h).children(
				"No pull request was reviewed and no CI run finished in this window. Widen the window.",
			),
		),
	)
}

const Loaded = (
	h: H,
	search: Search,
	githubStatus: GithubIntegrationStatus | null,
	team: CodeReviewTeam,
	timeZone: string,
) =>
	VStack(h, { gap: "6" }).children(
		HeadlineStrip(h, team.totals),
		Highlights(h, team.members, search),
		ActivityPanel(h, search, githubStatus, team, timeZone),
		Scorecard(h, search, team.members),
	)

const Content = (h: H, search: Search, queries: Queries, timeZone: string) => {
	const failure = failureOf(queries.team)
	if (failure !== null)
		return ErrorState(h, { failure, title: "Couldn't load the team", onRetry: Msg.ClickedRetry() })
	const team = valueOf(queries.team)
	if (team === null) return TeamSkeleton(h, search)
	if (team.members.length === 0) return NoMembers(h, search, team)
	return Loaded(h, search, valueOf(queries.github), team, timeZone)
}

const isRepositoryId = Schema.is(VcsRepositoryId)

const searchHref = (search: Search) => hrefOf(AppRoute.CodeReviewTeam({ search }))
const navigate = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const teamImpl: Parameters<typeof TeamDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: {
		ClickedRetry: ($) => $.run(RefreshCodeReview.make({})),
		ClickedClearFilters: ($) => $.run(navigate({ ...$.props.search, repo: undefined })),
		// A second click on the sorted column goes back to by person.
		ClickedSort: ($, { sort }) => {
			const next = sort === sortOf($.props.search) ? "person" : sort
			return $.run(navigate({ ...$.props.search, sort: next === DEFAULT_SORT ? undefined : next }))
		},
		SelectedView: ($, { view }) =>
			$.run(navigate({ ...$.props.search, ranked: view === "ranked" ? undefined : false })),
		PickedRepository: ($, { value }) =>
			$.run(navigate({ ...$.props.search, repo: isRepositoryId(value) ? value : undefined })),
		PickedOption: ($) => $.model,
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
				CompleteTeamReloadSpin.make({ version: refreshVersion }),
			)
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
	},
	subscriptions: () => [reportBreadcrumbs(breadcrumbsOf("team"))],
	view: (h, model) => {
		const { search, context } = h.props
		const { queries } = h
		const filters = CodeReviewFilters(h, {
			id: FRAME_ID,
			search,
			githubStatus: valueOf(queries.github),
			reviewedOnly: false,
			kind: "author",
			options: [],
			selected: undefined,
			defaultPreset: DEFAULT_PRESET,
			presets: TimeRangePickerFoldkit.LONG_RANGE_PRESET_VALUES,
			window: valueOf(queries.window)?.window ?? null,
			isReloading: model.isReloading,
			isFailed: failureOf(queries.team) !== null,
			onPickRepository: (value) => Msg.PickedRepository({ value }),
			onPickOption: () => Msg.PickedOption(),
			onPickWindow: (patch) => Msg.PickedTimeRange({ patch }),
			onRejectWindow: (maxRangeSeconds) => Msg.RejectedTimeRange({ maxRangeSeconds }),
			onResetWindow: Msg.ClickedResetTimeRange(),
			onReload: Msg.ClickedReload(),
		})
		return CodeReviewLayout(
			h,
			{
				active: "team",
				search,
				toolbar: filters.actions,
				// The repository alone: the team is everyone, never one author.
				filters: filters.filters.slice(0, 1),
			},
			[Content(h, search, queries, context.timeZone)],
		)
	},
}

export const TeamPageNoDeps = TeamDef.make(teamImpl)

export const TeamPage = TeamPageNoDeps.pipe(
	Component.provide([
		ResolveCodeReviewWindow.layer,
		GithubStatus.layer,
		GetCodeReviewTeam.layer,
		RefreshCodeReview.layer,
		...appRequestsLayer,
	]),
)
