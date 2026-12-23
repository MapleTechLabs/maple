/** The error issue page on fixture data, for its tests and lab entries: no API, no writes. */
import type { AiCardGate } from "@maple/domain/billing"
import type {
	ErrorIssueAffectedUsersResponse,
	ErrorIssueEventsResponse,
	ErrorIssueGroupingResponse,
	ErrorIssueId,
	ErrorIssuePullRequestsResponse,
	ErrorIssueSimilarResponse,
	ErrorIssueVerificationsResponse,
	GithubIntegrationStatus,
	IssueEscalationAttemptsResponse,
	VcsPullRequestsResponse,
} from "@maple/domain/http"
import type { V2AnomalyIncident, V2ErrorIssueDetail, V2Investigation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Stream } from "effect"
import type { ErrorIssueSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetErrorIssueDetail,
	GetGithubStatus,
	GetIssueGrouping,
	ListIssueAffectedUsers,
	ListIssueAnomalies,
	ListIssueEscalations,
	ListIssueEvents,
	ListIssueInvestigations,
	ListIssuePullRequests,
	ListIssueVerifications,
	ListSimilarIssues,
	ListVcsPullRequests,
	ParseIssueMarkdown,
	ReadAlertDestinations,
	ResolveIssueWindow,
} from "../../queries/error-issue"
import { ReadSessionGrants } from "../../queries/session-grants"
import type { Platform } from "../../root/shell/shortcuts"
import {
	CommentOnIssue,
	CreateIssueInvestigation,
	EvaluateEscalation,
	LinkPullRequest,
	MergeSimilarIssue,
	RefreshErrorIssue,
	RefreshIssueGrouping,
	RetryIssueEvents,
	RetryIssueGrouping,
	RetryIssuePullRequests,
	RetrySimilarIssues,
	RunIssueWrite,
	SplitOutFingerprint,
	UnlinkPullRequest,
} from "./commands"
import { ISSUE_NOW, ISSUE_WINDOW } from "./fixture-wire"
import { issuePageImpl } from "./issue-impl"
import { ENTRY_MODEL, IssueDef } from "./IssuePage"
import type { IssueModel } from "./messages"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type IssueAnswers = Readonly<{
	detail?: Answer<V2ErrorIssueDetail> | undefined
	affectedUsers?: Answer<ErrorIssueAffectedUsersResponse> | undefined
	events?: Answer<ErrorIssueEventsResponse> | undefined
	escalations?: Answer<IssueEscalationAttemptsResponse> | undefined
	pullRequests?: Answer<ErrorIssuePullRequestsResponse> | undefined
	verifications?: Answer<ErrorIssueVerificationsResponse> | undefined
	investigations?: Answer<ReadonlyArray<V2Investigation>> | undefined
	anomalies?: Answer<ReadonlyArray<V2AnomalyIncident>> | undefined
	githubStatus?: Answer<GithubIntegrationStatus> | undefined
	vcsPullRequests?: Answer<VcsPullRequestsResponse> | undefined
	grouping?: Answer<ErrorIssueGroupingResponse> | undefined
	similar?: Answer<ErrorIssueSimilarResponse> | undefined
	destinations?: ReadonlyArray<Readonly<{ id: string; name: string }>> | undefined
	/** The chart library loaded; it never answers when false. */
	chartRuntime?: boolean | undefined
	/** The theme's colours; they never answer when absent. */
	colors?: ThemeColors | undefined
	/** The session's grants; every permission when absent. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** The real chart library and theme colours (a lab in the browser), over `chartRuntime` and `colors`. */
	liveChartEnv?: boolean | undefined
}>

const orNever = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

/** The page's reads answered as given, its window fixed; its writes never answer. */
const fixtureData = (answers: IssueAnswers) =>
	Layer.mergeAll(
		ResolveIssueWindow.toLayer(() => Effect.succeed({ window: ISSUE_WINDOW, nowMs: ISSUE_NOW })),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		GetErrorIssueDetail.toLayer(() => orNever(answers.detail)),
		ListIssueAffectedUsers.toLayer(() => orNever(answers.affectedUsers)),
		ListIssueEvents.toLayer(() => orNever(answers.events)),
		ListIssueEscalations.toLayer(() => orNever(answers.escalations)),
		ListIssuePullRequests.toLayer(() => orNever(answers.pullRequests)),
		ListIssueVerifications.toLayer(() => orNever(answers.verifications)),
		ListIssueInvestigations.toLayer(() => orNever(answers.investigations)),
		ListIssueAnomalies.toLayer(() => orNever(answers.anomalies)),
		GetGithubStatus.toLayer(() => orNever(answers.githubStatus)),
		ListVcsPullRequests.toLayer(() => orNever(answers.vcsPullRequests)),
		GetIssueGrouping.toLayer(() => orNever(answers.grouping)),
		ListSimilarIssues.toLayer(() => orNever(answers.similar)),
		ReadAlertDestinations.toLayer(() => Stream.make(answers.destinations ?? [])),
		ParseIssueMarkdown.layer,
		LoadChartRuntime.toLayer(() => (answers.chartRuntime === true ? Effect.succeed({}) : Effect.never)),
		ReadThemeColors.toLayer(() =>
			answers.colors === undefined ? Stream.never : Stream.make(answers.colors),
		),
		RunIssueWrite.toLayer(() => Effect.never),
		EvaluateEscalation.toLayer(() => Effect.never),
		CreateIssueInvestigation.toLayer(() => Effect.never),
		LinkPullRequest.toLayer(() => Effect.never),
		UnlinkPullRequest.toLayer(() => Effect.never),
		CommentOnIssue.toLayer(() => Effect.never),
		SplitOutFingerprint.toLayer(() => Effect.never),
		MergeSimilarIssue.toLayer(() => Effect.never),
		RefreshErrorIssue.toLayer(() => Effect.void),
		RefreshIssueGrouping.toLayer(() => Effect.void),
		RetryIssueEvents.toLayer(() => Effect.void),
		RetryIssueGrouping.toLayer(() => Effect.void),
		RetryIssuePullRequests.toLayer(() => Effect.void),
		RetrySimilarIssues.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const issueFixtureLayer = (answers: IssueAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at UTC on a desktop viewport; `requiresSession` makes it read the grants. */
export const issueFixtureProps = (
	orgId: string,
	issueId: ErrorIssueId,
	search: typeof ErrorIssueSearch.Type,
	options: Readonly<{
		requiresSession?: boolean
		aiCardGate?: AiCardGate | undefined
		platform?: Platform | undefined
	}> = {},
) => ({
	issueId,
	search,
	context: {
		...fixtureNativeContext({
			orgId,
			timeZone: "UTC",
			requiresSession: options.requiresSession ?? false,
			...Option.match(Option.fromUndefinedOr(options.platform), {
				onNone: () => undefined,
				onSome: (platform) => ({ platform }),
			}),
		}),
		aiCardGate: options.aiCardGate ?? null,
	},
	media: DESKTOP_MEDIA,
})

export type IssueSeed = Partial<IssueModel>

/** The page entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededIssuePage = (seed: IssueSeed) =>
	IssueDef.make({ ...issuePageImpl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

/** The page on fixture data with the real app requests, for the shell lab, which mounts it as an island. */
export const issueIslandFixturePage = (answers: IssueAnswers, seed: IssueSeed = {}) =>
	seededIssuePage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
