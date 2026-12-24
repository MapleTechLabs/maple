/**
 * The error issue page's reads: its window, the issue over it, the rail's affected users, the
 * timeline, escalations, pull requests, verifications, linked investigations and anomalies, the
 * attach dialog's GitHub connection and pull requests, the Grouping tab, and the alert destinations.
 */
import {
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
import { V2AnomalyIncident, V2ErrorIssueDetail, V2Investigation } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Schema, Stream } from "effect"
import { resolveWindow, TimeWindow } from "../data/time-range"
import { parseMarkdownTexts } from "../kit/markdown"
import { MarkdownDocument } from "../kit/markdown-document"
import { MapleApiV2Client, MapleInternalApiClient } from "../platform/api-clients"
import { liveRows, orgLiveQuery } from "./live"

/** What a write re-reads: the issue, its affected users, timeline, escalations, PRs and verifications. */
export const ErrorIssueTag = Query.Tag("errorIssue")
/** The Grouping tab's reads; a split or merge re-reads them. */
export const ErrorIssueGroupingTag = Query.Tag("errorIssueGrouping")
/** The linked investigations; starting one re-reads them. */
export const ErrorIssueInvestigationsTag = Query.Tag("errorIssueInvestigations")

const loadFailure = <A, E>(effect: Effect.Effect<A, E>) => Effect.mapError(effect, toLoadFailure)

export const IssueWindowArgs = {
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	/** Reload's count: `0` snaps the window to the minute, a reload reads up to now. */
	refreshVersion: Schema.Number,
}

export const ResolvedIssueWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type ResolvedIssueWindow = typeof ResolvedIssueWindow.Type

/** The URL's range against the clock; it reads again only when its inputs move. */
export class ResolveIssueWindow extends Query.Service<ResolveIssueWindow>()("maple/ResolveIssueWindow", {
	args: IssueWindowArgs,
	success: ResolvedIssueWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, timeZone, snap: refreshVersion === 0 },
				nowMs,
			),
			nowMs,
		})),
	)
}

export const DetailQuery = Schema.Struct({
	start_time: Schema.String,
	end_time: Schema.String,
	bucket_seconds: Schema.Number,
	sample_limit: Schema.Number,
})
export type DetailQuery = typeof DetailQuery.Type

const IssueArgs = { orgId: Schema.String, issueId: ErrorIssueId }

/** The issue over the window: its counts, buckets, samples, incidents and environments. */
export class GetErrorIssueDetail extends Query.Service<GetErrorIssueDetail>()("maple/GetErrorIssueDetail", {
	args: { ...IssueArgs, query: DetailQuery },
	success: V2ErrorIssueDetail,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorIssueTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ issueId, query }) =>
					loadFailure(client.errorIssues.retrieve({ params: { id: issueId }, query })),
		),
	)
}

/** The end users the issue hit in the window, for the rail's Affected users group. */
export class ListIssueAffectedUsers extends Query.Service<ListIssueAffectedUsers>()(
	"maple/ListIssueAffectedUsers",
	{
		args: { ...IssueArgs, startTime: Schema.String, endTime: Schema.String },
		success: ErrorIssueAffectedUsersResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorIssueTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, startTime, endTime }) =>
					loadFailure(
						client.errors.listIssueAffectedUsers({
							params: { issueId },
							query: { startTime, endTime },
						}),
					),
		),
	)
}

/** The timeline's events, the latest 200. */
export class ListIssueEvents extends Query.Service<ListIssueEvents>()("maple/ListIssueEvents", {
	args: IssueArgs,
	success: ErrorIssueEventsResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorIssueTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(
						client.errors.listIssueEvents({ params: { issueId }, query: { limit: 200 } }),
					),
		),
	)
}

export class ListIssueEscalations extends Query.Service<ListIssueEscalations>()(
	"maple/ListIssueEscalations",
	{
		args: IssueArgs,
		success: IssueEscalationAttemptsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorIssueTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(client.errors.listIssueEscalations({ params: { issueId } })),
		),
	)
}

export class ListIssuePullRequests extends Query.Service<ListIssuePullRequests>()(
	"maple/ListIssuePullRequests",
	{
		args: IssueArgs,
		success: ErrorIssuePullRequestsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorIssueTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(client.errors.listIssuePullRequests({ params: { issueId } })),
		),
	)
}

export class ListIssueVerifications extends Query.Service<ListIssueVerifications>()(
	"maple/ListIssueVerifications",
	{
		args: IssueArgs,
		success: ErrorIssueVerificationsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorIssueTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(client.errors.listIssueVerifications({ params: { issueId } })),
		),
	)
}

/** The investigations opened over this issue, the latest first. */
export class ListIssueInvestigations extends Query.Service<ListIssueInvestigations>()(
	"maple/ListIssueInvestigations",
	{
		args: IssueArgs,
		success: Schema.Array(V2Investigation),
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [ErrorIssueInvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ issueId }) =>
					loadFailure(
						Effect.map(
							client.investigations.list({ query: { issue_id: issueId, limit: 10 } }),
							(response) => response.data,
						),
					),
		),
	)
}

/** Detector incidents linked to this issue. */
export class ListIssueAnomalies extends Query.Service<ListIssueAnomalies>()("maple/ListIssueAnomalies", {
	args: IssueArgs,
	success: Schema.Array(V2AnomalyIncident),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [ErrorIssueTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ issueId }) =>
					loadFailure(
						Effect.map(
							client.anomalies.listIncidents({ query: { error_issue_id: issueId, limit: 50 } }),
							(response) => response.data,
						),
					),
		),
	)
}

/** The attach dialog's GitHub connection. */
export class GetGithubStatus extends Query.Service<GetGithubStatus>()("maple/GetGithubStatus", {
	args: { orgId: Schema.String },
	success: GithubIntegrationStatus,
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.map(MapleInternalApiClient, (client) => () => loadFailure(client.integrations.githubStatus())),
	)
}

/** `VCS_PULL_REQUESTS_DEFAULT_LIMIT` pull requests of the picked repository. */
export class ListVcsPullRequests extends Query.Service<ListVcsPullRequests>()("maple/ListVcsPullRequests", {
	args: { orgId: Schema.String, repository: Schema.String },
	success: VcsPullRequestsResponse,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ repository }) =>
					loadFailure(client.integrations.vcsPullRequests({ query: { repository, limit: 50 } })),
		),
	)
}

/** The issue's fingerprints and the rule that put each one here. */
export class GetIssueGrouping extends Query.Service<GetIssueGrouping>()("maple/GetIssueGrouping", {
	args: IssueArgs,
	success: ErrorIssueGroupingResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorIssueGroupingTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(client.errors.getIssueGrouping({ params: { issueId } })),
		),
	)
}

/** Open issues in the same service and type with a similar message. */
export class ListSimilarIssues extends Query.Service<ListSimilarIssues>()("maple/ListSimilarIssues", {
	args: IssueArgs,
	success: ErrorIssueSimilarResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorIssueGroupingTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId }) =>
					loadFailure(client.errors.listSimilarIssues({ params: { issueId } })),
		),
	)
}

/** The alert destinations the escalation confirmation names. */
export const DestinationName = Schema.Struct({ id: Schema.String, name: Schema.String })
export type DestinationName = typeof DestinationName.Type

/** The org's alert destinations, live. */
export class ReadAlertDestinations extends Query.StreamService<ReadAlertDestinations>()(
	"maple/ReadAlertDestinations",
	{ args: { orgId: Schema.String }, success: Schema.Array(DestinationName) },
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			Stream.map(
				liveRows((q) => q.from({ d: set.alertDestinations })),
				(rows) => Arr.map(rows, (row) => ({ id: row.id, name: row.name })),
			),
		),
	)
}

/** An issue timeline message's markdown parse; `null` when the parser rejects it (rendered as plain text). */
export class ParseIssueMarkdown extends Query.Service<ParseIssueMarkdown>()("maple/ParseIssueMarkdown", {
	args: { text: Schema.String },
	success: Schema.NullOr(MarkdownDocument),
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ text }) =>
		Effect.map(parseMarkdownTexts([text]), (parsed) => parsed[0]?.document ?? null),
	)
}
