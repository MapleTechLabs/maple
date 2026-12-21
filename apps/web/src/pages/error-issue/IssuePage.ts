/** `/errors/issues/$issueId`: the component, its reads, and what its update and view derive from them. */
import { type ErrorIssueDetailResponse, ErrorIssueId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { anomalyIncidentFromV2 } from "../../data/anomaly-incidents"
import { errorIssueDetailFromV2 } from "../../data/error-issues"
import { ErrorIssueSearch } from "../../route/search"
import { nativePageProps } from "../../context"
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
import { MESSAGE_TYPES, renderPayload } from "./activity-format"
import { githubOf } from "./AttachDialog"
import { DEFAULT_PRESET, detailQueryOf, tabOf } from "./issue-data"
import { IssueMessage, IssueModel } from "./messages"
import { OCCURRENCE_TOKENS } from "./view-chart"
import type { IssueView } from "./view-context"

export const IssueProps = nativePageProps({ issueId: ErrorIssueId, search: ErrorIssueSearch })
export type IssueProps = typeof IssueProps.Type

type Read<A> = AsyncResult.AsyncResult<A, unknown>

const valueOr = <A>(read: Read<A>): A | null => (AsyncResult.isSuccess(read) ? read.value : null)

/** The issue, once read: its kind decides whether the Grouping tab reads. */
const isErrorIssue = (detail: Read<{ readonly kind: string }>) =>
	AsyncResult.isSuccess(detail) && detail.value.kind === "error"

export const IssueDef = Html.component({
	name: "ErrorIssuePage",
	props: IssueProps,
	model: IssueModel,
	message: IssueMessage,
	queries: {
		window: {
			query: ResolveIssueWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		detail: {
			query: GetErrorIssueDetail,
			args: ({ props, queries }) => {
				const resolved = valueOr(queries.window)
				return resolved === null
					? undefined
					: {
							orgId: props.context.orgId,
							issueId: props.issueId,
							query: detailQueryOf(resolved.window),
						}
			},
		},
		affectedUsers: {
			query: ListIssueAffectedUsers,
			args: ({ props, queries }) => {
				const resolved = valueOr(queries.window)
				return resolved === null
					? undefined
					: { orgId: props.context.orgId, issueId: props.issueId, ...resolved.window }
			},
		},
		events: { query: ListIssueEvents, args: ({ props }) => issueArgs(props) },
		investigations: { query: ListIssueInvestigations, args: ({ props }) => issueArgs(props) },
		pullRequests: { query: ListIssuePullRequests, args: ({ props }) => issueArgs(props) },
		verifications: { query: ListIssueVerifications, args: ({ props }) => issueArgs(props) },
		escalations: { query: ListIssueEscalations, args: ({ props }) => issueArgs(props) },
		/** Linked detector incidents, read once the issue loads. */
		anomalies: {
			query: ListIssueAnomalies,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.detail) ? issueArgs(props) : undefined,
		},
		/** The attach dialog's GitHub connection, read once the rail with the dialog mounts. */
		githubStatus: {
			query: GetGithubStatus,
			args: ({ props, model, queries }) =>
				AsyncResult.isSuccess(queries.detail) && model.isRightRailMounted
					? { orgId: props.context.orgId }
					: undefined,
		},
		/** The picked (or suggested) repository's pull requests; never asked without one. */
		vcsPullRequests: {
			query: ListVcsPullRequests,
			args: ({ props, model, queries }) => {
				const { repository } = githubOf(
					valueOr(queries.githubStatus),
					valueOr(queries.pullRequests)?.suggestedRepository ?? null,
					model.attachRepository,
				)
				return repository === null ? undefined : { orgId: props.context.orgId, repository }
			},
		},
		/** Only an open Grouping tab on a loaded error issue reads, so the first paint never waits on it. */
		grouping: {
			query: GetIssueGrouping,
			args: ({ props, queries }) =>
				tabOf(props.search) === "grouping" && isErrorIssue(queries.detail)
					? issueArgs(props)
					: undefined,
		},
		similar: {
			query: ListSimilarIssues,
			args: ({ props, queries }) =>
				tabOf(props.search) === "grouping" && isErrorIssue(queries.detail)
					? issueArgs(props)
					: undefined,
		},
		destinations: { query: ReadAlertDestinations, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** Activity message bodies parsed once through the shared lazy markdown pipeline. */
		markdown: {
			queryMany: ParseIssueMarkdown,
			args: ({ props, queries }) => {
				if (tabOf(props.search) !== "activity" || !AsyncResult.isSuccess(queries.events)) return []
				return Arr.map(
					Arr.dedupe(
						Arr.flatMap(queries.events.value.events, (event) => {
							if (!MESSAGE_TYPES.has(event.type)) return []
							const body = renderPayload(event)
							return body ? [body] : []
						}),
					),
					(text) => ({ text }),
				)
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: OCCURRENCE_TOKENS }) },
	},
})

function issueArgs(props: IssueProps) {
	return { orgId: props.context.orgId, issueId: props.issueId }
}

export type IssueQueries = Parameters<Parameters<typeof IssueDef.view>[0]>[0]["queries"]

/** The page's state: its issue loading, failed, gone, or in. */
export type PageState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "NotFound" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; detail: ErrorIssueDetailResponse }>

const isNotFound = (failure: LoadFailure) => failure._tag === "@maple/http/errors/ErrorIssueNotFoundError"

const failedState = (failure: LoadFailure): PageState =>
	isNotFound(failure) ? { _tag: "NotFound" } : { _tag: "Failed", failure }

export const pageStateOf = (queries: Pick<IssueQueries, "detail">): PageState =>
	AsyncResult.matchWithError(queries.detail, {
		onInitial: (): PageState => ({ _tag: "Loading" }),
		onError: failedState,
		onDefect: (defect) => failedState(toLoadFailure(defect)),
		onSuccess: (result): PageState => ({ _tag: "Loaded", detail: errorIssueDetailFromV2(result.value) }),
	})

export const detailOf = (queries: Pick<IssueQueries, "detail">): Option.Option<ErrorIssueDetailResponse> =>
	AsyncResult.isSuccess(queries.detail)
		? Option.some(errorIssueDetailFromV2(queries.detail.value))
		: Option.none()

/** The viewer's grants: every permission without a session, else the session's once it answers. */
export const grantsOf = (
	props: IssueProps,
	queries: Pick<IssueQueries, "grants">,
): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

/** The parsed activity markdown documents in hand, keyed by source text. */
const markdownOf = (queries: Pick<IssueQueries, "markdown">) => {
	const parsed = new Map(
		Arr.flatMap(queries.markdown, (entry) =>
			AsyncResult.isSuccess(entry.result) ? [[entry.args.text, entry.result.value] as const] : [],
		),
	)
	return (text: string) => parsed.get(text) ?? null
}

/** What the views read, gathered once per render. */
export const issueViewOf = (props: IssueProps, model: IssueModel, queries: IssueQueries): IssueView => {
	const resolved = valueOr(queries.window)
	const theme = valueOr(queries.themeColors)
	// A runtime that failed to load still draws the chart's frame, as the Foldkit page did.
	const isRuntimeSettled = !AsyncResult.isInitial(queries.chartRuntime)
	return {
		model,
		issueId: props.issueId,
		search: props.search,
		reads: queries,
		markdown: markdownOf(queries),
		anomalies: AsyncResult.isSuccess(queries.anomalies)
			? Arr.map(queries.anomalies.value, anomalyIncidentFromV2)
			: [],
		grants: grantsOf(props, queries),
		window: resolved?.window ?? null,
		nowMs: resolved?.nowMs ?? 0,
		timeZone: props.context.timeZone,
		platform: props.context.platform ?? "mac",
		aiCardGate: props.context.aiCardGate ?? undefined,
		chartTheme: isRuntimeSettled ? theme : null,
	}
}

/** The Model on entry: nothing open, nothing written, the chart at rest. */
export const ENTRY_MODEL: IssueModel = {
	refreshVersion: 0,
	isReloading: false,
	leaseNowMs: 0,
	isRightRailMounted: false,
	openSkippedFrames: [],
	stackIdentity: null,
	stackToggles: [],
	isShowingRawStack: false,
	splittingHash: null,
	mergingIssueId: null,
	groupingError: null,
	busy: [],
	isStartingInvestigation: false,
	isAttachOpen: false,
	attachOpening: 0,
	attachDraft: "",
	attachRepository: null,
	isAttaching: false,
	isDetaching: false,
	isShowingEarlier: false,
	commentDraft: "",
	isCommenting: false,
	severityPick: 0,
	pendingSeverity: null,
	issueIdCopy: "idle",
	issueIdCopyGeneration: 0,
	chart: Chart.init(),
}
