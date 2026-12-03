// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { defineNativePage, type NativePageSpec } from "../../island"
import { appRequestsLayer } from "../../app-requests"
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
	ReadAlertDestinations,
	ResolveIssueWindow,
} from "../../queries/error-issue"
import { ReadSessionGrants } from "../../queries/session-grants"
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
	RetrySimilarIssues,
	RunIssueWrite,
	SplitOutFingerprint,
	UnlinkPullRequest,
} from "./commands"
import { ErrorIssuePageNoDeps } from "./issue-impl"
import { IssueProps } from "./IssuePage"
import type { IssueProps as IssuePropsType } from "./IssuePage"

/** The page's reads, as the app answers them. */
export const errorIssueQueryLayers = [
	ResolveIssueWindow.layer,
	ReadSessionGrants.layer,
	GetErrorIssueDetail.layer,
	ListIssueAffectedUsers.layer,
	ListIssueEvents.layer,
	ListIssueInvestigations.layer,
	ListIssuePullRequests.layer,
	ListIssueVerifications.layer,
	ListIssueEscalations.layer,
	ListIssueAnomalies.layer,
	GetGithubStatus.layer,
	ListVcsPullRequests.layer,
	GetIssueGrouping.layer,
	ListSimilarIssues.layer,
	ReadAlertDestinations.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
] as const

/** The page's writes and the re-reads they ask for. */
export const errorIssueCommandLayers = [
	RunIssueWrite.layer,
	EvaluateEscalation.layer,
	CreateIssueInvestigation.layer,
	LinkPullRequest.layer,
	UnlinkPullRequest.layer,
	CommentOnIssue.layer,
	SplitOutFingerprint.layer,
	MergeSimilarIssue.layer,
	RefreshErrorIssue.layer,
	RefreshIssueGrouping.layer,
	RetryIssueEvents.layer,
	RetryIssueGrouping.layer,
	RetrySimilarIssues.layer,
] as const

export const ErrorIssuePage = ErrorIssuePageNoDeps.pipe(
	Component.provide([...errorIssueQueryLayers, ...errorIssueCommandLayers, ...appRequestsLayer]),
)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const errorIssuePageSpec: NativePageSpec<"ErrorIssue", IssuePropsType> = {
	routes: ["ErrorIssue"],
	key: (route) => route.issueId,
	propsSchema: IssueProps,
	props: (route, envelope) => ({ issueId: route.issueId, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Errors", href: "/errors" }, { label: "Loading…" }],
}

/** `/errors/issues/$issueId`: one instance per issue; tab and window changes arrive as props. */
export const page = defineNativePage("ErrorIssue", ErrorIssuePage, errorIssuePageSpec)
