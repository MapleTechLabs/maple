/** What the error issue page's views read: its Model, the URL, the viewer, the clock and the reads. */
import type { AiCardGate } from "@maple/domain/billing"
import type {
	AnomalyIncidentDocument,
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
import type { V2Investigation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../data/time-range"
import type { MarkdownDocument } from "../../kit/markdown-document"
import type { Platform } from "../../root/shell/shortcuts"
import type { Search } from "./issue-data"
import type { IssueModel } from "./messages"

type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** The page's reads besides the issue itself, as its queries hold them. */
export type IssueReads = Readonly<{
	events: Read<ErrorIssueEventsResponse>
	affectedUsers: Read<ErrorIssueAffectedUsersResponse>
	investigations: Read<ReadonlyArray<V2Investigation>>
	pullRequests: Read<ErrorIssuePullRequestsResponse>
	verifications: Read<ErrorIssueVerificationsResponse>
	escalations: Read<IssueEscalationAttemptsResponse>
	githubStatus: Read<GithubIntegrationStatus>
	vcsPullRequests: Read<VcsPullRequestsResponse>
	grouping: Read<ErrorIssueGroupingResponse>
	similar: Read<ErrorIssueSimilarResponse>
}>

export type IssueView = Readonly<{
	model: IssueModel
	issueId: ErrorIssueId
	search: Search
	reads: IssueReads
	/** Parsed markdown bodies for the activity timeline, keyed by raw text. */
	markdown: (text: string) => MarkdownDocument | null
	/** The linked detector incidents, decoded. */
	anomalies: ReadonlyArray<AnomalyIncidentDocument>
	grants: ReadonlyArray<Policy.Permission>
	window: TimeWindow | null
	/** The clock the window was resolved at. */
	nowMs: number
	timeZone: string
	platform: Platform
	aiCardGate: AiCardGate | undefined
	/** The chart's library and colours, once both are in. */
	chartTheme: ThemeColors | null
}>

export const valueOf = <A>(read: Read<A>): Option.Option<A> =>
	AsyncResult.isSuccess(read) ? Option.some(read.value) : Option.none()

export const canTriage = (view: IssueView): boolean => Policy.can(view.grants, "error_issues:triage")

export const canRunInvestigations = (view: IssueView): boolean =>
	Policy.can(view.grants, "investigations:run")

export const clockOf = (view: IssueView) => ({ nowMs: view.nowMs, timeZone: view.timeZone })

export const linkedInvestigationOf = (view: IssueView): V2Investigation | null =>
	Option.getOrNull(
		Option.flatMap(valueOf(view.reads.investigations), (list) => Option.fromNullishOr(list[0])),
	)

export const eventCountOf = (view: IssueView): number =>
	Option.match(valueOf(view.reads.events), { onNone: () => 0, onSome: (value) => value.events.length })

export const escalationsOf = (view: IssueView) =>
	Option.match(valueOf(view.reads.escalations), { onNone: () => [], onSome: (value) => value.attempts })

export const pullRequestsOf = (view: IssueView) =>
	Option.match(valueOf(view.reads.pullRequests), {
		onNone: () => [],
		onSome: (value) => value.pullRequests,
	})

export const latestVerificationOf = (view: IssueView) =>
	Option.getOrNull(
		Option.flatMap(valueOf(view.reads.verifications), (value) =>
			Option.fromNullishOr(value.verifications[0]),
		),
	)
