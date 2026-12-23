/** The error issue page's init, update, subscriptions and view; tests make it again over a seeded Model. */
import { ErrorIssuePullRequestId, IssueSeverity } from "@maple/domain/http"
import { type Component, Subscription } from "effect/ui"
import { toEpochMs } from "@maple/ui/lib/time-format"
import * as Chart from "@maple/views/charts/chart"
import { formatWarehouseDateTime } from "@maple/query-client"
import { Number as Num, Array as Arr, Clock, Duration, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { agentPromptFromIssue } from "../../kit/agent-debug-prompt"
import { copiedTitle, copyFailedTitle } from "../../kit/clipboard"
import { presentTicks } from "../../data/poll"
import { AppRoute, hrefOf } from "../../route"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { CloseRailSheet, Navigate, toast } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { railSheetsOf } from "../../kit/DashboardPage"
import { CONTEXT_RAIL, NO_RAILS } from "../../outbox"
import { githubOf, typedPullRequestUrl } from "./AttachDialog"
import {
	CommentOnIssue,
	CompleteIssueReloadSpin,
	CopyIssueId,
	CopyIssueText,
	CreateIssueInvestigation,
	EvaluateEscalation,
	HoldIssueIdCopy,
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
import { bucketRangeOf, chartWindowOf, DEFAULT_PRESET, type Search, investigationPayload } from "./issue-data"
import {
	detailOf,
	ENTRY_MODEL,
	IssueDef,
	type IssueProps,
	type IssueQueries,
	issueViewOf,
	pageStateOf,
	type PageState,
} from "./IssuePage"
import {
	canStartWrite,
	destinationNamesOf,
	ERROR_TITLE,
	settledBusy,
	startedBusy,
	successTitle,
	transitionOf,
} from "./issue-writes"
import { IssueMessage, type IssueModel, type IssueWrite } from "./messages"
import { IssueLoaded } from "./view"
import { issueLogsHref, ruleIdOf } from "./view-header"
import { stackIdentityOf } from "./view-overview"
import { IssueNotFound, IssueSkeleton } from "./view-skeleton"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { DashboardPage } from "../../kit/DashboardPage"

type Impl = Parameters<typeof IssueDef.make>[0]
/** What a helper reads off an update's `$`. */
type Ctx = Readonly<{ props: IssueProps; queries: IssueQueries; model: IssueModel }>
type Step<R, L> = Component.Step<IssueModel, IssueMessage, never, R, L>

const navigateTo = (url: string) => Navigate.make({ url, isReplace: false })

const issueHref = (props: IssueProps, search: Search) =>
	hrefOf(AppRoute.ErrorIssue({ issueId: props.issueId, search }))

const investigationHref = (id: string) => hrefOf(AppRoute.Investigation({ id, search: {} }))

const issueArgs = (props: IssueProps) => ({ orgId: props.context.orgId, issueId: props.issueId })

const decodePullRequestId = Schema.decodeUnknownOption(ErrorIssuePullRequestId)
const isIssueSeverity = Schema.is(IssueSeverity)

/** Starts a write unless one of its kind is in flight; `$` is the update's, `model` the one to start from. */
const startWrite = <R, L>($: Step<R, L> & Pick<Ctx, "props">, model: IssueModel, write: IssueWrite) =>
	canStartWrite(model, write)
		? $.set({ ...model, busy: startedBusy(model, write) }).run(
				RunIssueWrite.make({ issueId: $.props.issueId, write }),
			)
		: $.set(model)

const ATTACH_CLEARED = { attachDraft: "", attachRepository: null } satisfies Partial<IssueModel>

const openedAttach = (model: IssueModel): IssueModel => ({
	...model,
	...ATTACH_CLEARED,
	isAttachOpen: true,
	attachOpening: Num.increment(model.attachOpening),
})

const attach = <R, L>($: Step<R, L> & Ctx, url: string | null) =>
	url === null || $.model.isAttaching
		? $.model
		: $.evolve({ isAttaching: true }).run(LinkPullRequest.make({ issueId: $.props.issueId, url }))

const githubOfStep = ($: Ctx) =>
	githubOf(
		AsyncResult.isSuccess($.queries.githubStatus) ? $.queries.githubStatus.value : null,
		AsyncResult.isSuccess($.queries.pullRequests)
			? $.queries.pullRequests.value.suggestedRepository
			: null,
		$.model.attachRepository,
	)

const hasNoPullRequests = ($: Ctx) =>
	!AsyncResult.isSuccess($.queries.pullRequests) || $.queries.pullRequests.value.pullRequests.length === 0

/** The stack on screen; toggles made on another one start over from its defaults. */
const currentStack = ($: Ctx): Pick<IssueModel, "stackIdentity" | "stackToggles" | "isShowingRawStack"> => {
	const identity = Option.match(detailOf($.queries), {
		onNone: () => null,
		onSome: (detail) => stackIdentityOf(detail.latestStacktrace, detail.latestStack),
	})
	return identity === $.model.stackIdentity
		? $.model
		: { stackIdentity: identity, stackToggles: [], isShowingRawStack: false }
}

const isGroupingBusy = (model: IssueModel) => model.splittingHash !== null || model.mergingIssueId !== null

const crumbOf = (state: PageState): string =>
	state._tag === "Loaded"
		? state.detail.issue.exceptionType || state.detail.issue.errorLabel || "Unlabelled error"
		: state._tag === "NotFound"
			? "Not found"
			: state._tag === "Failed"
				? "Error"
				: "Loading…"

const breadcrumbsOf = (state: PageState): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Errors", href: "/errors" },
	{ label: crumbOf(state) },
]

/** The lease countdown's clock: at once, every second while the tab is shown, ending at expiry. */
const leaseClock = (expiresAtMs: number | null) =>
	Subscription.make("lease-clock", expiresAtMs, (expires) =>
		expires === null
			? Stream.empty
			: presentTicks(Duration.seconds(1)).pipe(
					Stream.mapEffect(() => Clock.currentTimeMillis),
					Stream.takeUntil((nowMs) => nowMs >= expires),
					Stream.map((nowMs) => IssueMessage.TickedLeaseClock({ nowMs })),
				),
	)

/** When the held lease expires, or null once there is none or the clock has passed it. */
const liveLeaseExpiry = (state: PageState, model: IssueModel, windowNowMs: number): number | null => {
	if (state._tag !== "Loaded") return null
	const { issue } = state.detail
	if (issue.leaseHolder === null || issue.leaseExpiresAt === null) return null
	const expiresAtMs = toEpochMs(issue.leaseExpiresAt)
	const nowMs = model.leaseNowMs === 0 ? windowNowMs : model.leaseNowMs
	return Number.isNaN(expiresAtMs) || nowMs >= expiresAtMs ? null : expiresAtMs
}

export const issuePageImpl: Impl = {
	init: ($) => $.set(ENTRY_MODEL),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true }).run(
				CompleteIssueReloadSpin.make({ version: refreshVersion }),
				RefreshErrorIssue.make({}),
				RefreshIssueGrouping.make({}),
			)
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshErrorIssue.make({})),
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo(
					issueHref($.props, {
						...$.props.search,
						startTime: undefined,
						endTime: undefined,
						timePreset: DEFAULT_PRESET,
					}),
				),
			),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo(issueHref($.props, { ...$.props.search, ...patch }))),
		// The picker's presets all fit this page's range, so a refusal has nothing to say.
		RejectedTimeRange: ($) => $.model,
		ClickedOccurrenceBar: ($) => {
			const window = AsyncResult.isSuccess($.queries.window) ? $.queries.window.value.window : null
			const bucket = Option.getOrNull($.model.chart.activeKey)
			const range =
				window === null || bucket === null
					? null
					: bucketRangeOf(bucket, chartWindowOf(window).bucketMs)
			return range === null
				? $.model
				: $.run(
						navigateTo(
							issueHref($.props, {
								...$.props.search,
								startTime: formatWarehouseDateTime(range.startMs),
								endTime: formatWarehouseDateTime(range.endMs),
								timePreset: undefined,
							}),
						),
					)
		},
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		ClickedInvestigation: ($, { id }) => $.run(navigateTo(investigationHref(id))),
		MountedRightRail: ($) =>
			$.model.isRightRailMounted ? $.model : $.evolve({ isRightRailMounted: true }),
		TickedLeaseClock: ($, { nowMs }) => $.evolve({ leaseNowMs: nowMs }),
		PickedState: ($, { value }) =>
			Option.match(detailOf($.queries), {
				onNone: () => $.model,
				onSome: (detail) => {
					const write = transitionOf(detail.issue.workflowState, value)
					return write === null ? $.model : startWrite($, $.model, write)
				},
			}),
		// Clearing writes at once; a level asks the escalation policy first.
		PickedSeverity: ($, { value }) => {
			const picked = { ...$.model, severityPick: Num.increment($.model.severityPick) }
			return isIssueSeverity(value)
				? $.set(picked).run(EvaluateEscalation.make({ severity: value, pick: picked.severityPick }))
				: startWrite($, picked, { _tag: "SetSeverity", severity: null })
		},
		ClickedClaim: ($) => startWrite($, $.model, { _tag: "Claim" }),
		ClickedUnmerge: ($) => startWrite($, $.model, { _tag: "Unmerge" }),
		ClickedExtendLease: ($) => startWrite($, $.model, { _tag: "Heartbeat" }),
		ClickedReleaseLease: ($) => startWrite($, $.model, { _tag: "Release" }),
		SucceededIssueWrite: ($, { write, severity }) => {
			const settled = { ...$.model, busy: settledBusy($.model.busy, write) }
			// "In review" with nothing attached is the moment the link is worth asking for.
			const asksForLink =
				write._tag === "Transition" && write.toState === "in_review" && hasNoPullRequests($)
			return $.set(asksForLink ? openedAttach(settled) : settled).run(
				toast("success", successTitle(write, severity)),
				RefreshErrorIssue.make({}),
			)
		},
		// A conflict means this tab is stale: it reads again so it shows the state that won.
		FailedIssueWrite: ($, { write, failure }) => {
			const settled = $.evolve({ busy: settledBusy($.model.busy, write) })
			const shown = toast("error", ERROR_TITLE[write._tag], failure.message)
			return failure.type === "conflict_error"
				? settled.run(shown, RefreshErrorIssue.make({}))
				: settled.run(shown)
		},
		EvaluatedEscalation: ($, { severity, pick, outcome, destinationIds }) => {
			if (pick !== $.model.severityPick) return $.model
			if (outcome !== "route") return startWrite($, $.model, { _tag: "SetSeverity", severity })
			const destinations = AsyncResult.isSuccess($.queries.destinations)
				? $.queries.destinations.value
				: []
			return $.evolve({
				pendingSeverity: {
					severity,
					destinationNames: destinationNamesOf(destinations, destinationIds),
				},
			})
		},
		FailedEvaluateEscalation: ($, { pick }) =>
			pick !== $.model.severityPick
				? $.model
				: $.run(
						toast(
							"error",
							"Couldn't check who gets notified, so the severity was not changed. Try again.",
						),
					),
		// Closing the dialog any other way drops the pending raise.
		ClosedSeverityConfirm: ($) => $.evolve({ pendingSeverity: null }),
		ClickedConfirmSeverity: ($) => {
			const pending = $.model.pendingSeverity
			const closed = { ...$.model, pendingSeverity: null }
			return pending === null
				? $.set(closed)
				: startWrite($, closed, { _tag: "SetSeverity", severity: pending.severity })
		},
		ClickedInvestigate: ($) =>
			$.model.isStartingInvestigation
				? $.model
				: Option.match(detailOf($.queries), {
						onNone: () => $.model,
						onSome: (detail) =>
							$.evolve({ isStartingInvestigation: true }).run(
								CreateIssueInvestigation.make({ payload: investigationPayload(detail) }),
							),
					}),
		SucceededInvestigate: ($, { id }) =>
			$.evolve({ isStartingInvestigation: false }).run(navigateTo(investigationHref(id))),
		FailedInvestigate: ($, { failure }) =>
			$.evolve({ isStartingInvestigation: false }).run(toast("error", failure.title, failure.message)),
		ClickedAttach: ($) => $.set(openedAttach($.model)),
		// What was typed and the picked repository are cleared whichever way the dialog closes.
		ClosedAttachDialog: ($) => $.evolve({ ...ATTACH_CLEARED, isAttachOpen: false }),
		ChangedAttachDraft: ($, { value }) => $.evolve({ attachDraft: value }),
		PickedAttachPullRequest: ($, { url }) => attach($, url),
		SubmittedAttach: ($) =>
			attach($, typedPullRequestUrl($.model.attachDraft, githubOfStep($).repository)),
		// The picked repository's pull requests, with the search cleared.
		PickedRepository: ($, { value }) =>
			$.evolve({
				attachDraft: "",
				attachRepository: value,
				attachOpening: Num.increment($.model.attachOpening),
			}),
		SucceededLinkPullRequest: ($) =>
			$.evolve({ ...ATTACH_CLEARED, isAttaching: false, isAttachOpen: false }).run(
				toast("success", "Pull request attached"),
				RefreshErrorIssue.make({}),
			),
		// A failure keeps the dialog open with the reference still in it.
		FailedLinkPullRequest: ($, { failure }) =>
			$.evolve({ isAttaching: false }).run(toast("error", failure.title, failure.message)),
		ClickedDetachPullRequest: ($, { id }) =>
			$.model.isDetaching || $.model.isAttaching
				? $.model
				: Option.match(decodePullRequestId(id), {
						onNone: () => $.model,
						onSome: (pullRequestId) =>
							$.evolve({ isDetaching: true }).run(
								UnlinkPullRequest.make({ issueId: $.props.issueId, pullRequestId }),
							),
					}),
		SucceededUnlinkPullRequest: ($) =>
			$.evolve({ isDetaching: false }).run(
				toast("success", "Pull request detached"),
				RefreshErrorIssue.make({}),
			),
		FailedUnlinkPullRequest: ($, { failure }) =>
			$.evolve({ isDetaching: false }).run(
				toast("error", "Couldn't detach the pull request", failure.message),
			),
		ClickedShowEarlier: ($) => $.evolve({ isShowingEarlier: true }),
		ChangedCommentDraft: ($, { value }) => $.evolve({ commentDraft: value }),
		ClickedComment: ($) =>
			Str.trim($.model.commentDraft).length === 0 || $.model.isCommenting
				? $.model
				: $.evolve({ isCommenting: true }).run(
						CommentOnIssue.make({ issueId: $.props.issueId, body: $.model.commentDraft }),
					),
		SucceededComment: ($) =>
			$.evolve({ isCommenting: false, commentDraft: "" }).run(
				toast("success", "Comment added"),
				RefreshErrorIssue.make({}),
			),
		FailedComment: ($, { failure }) =>
			$.evolve({ isCommenting: false }).run(toast("error", "Couldn't add comment", failure.message)),
		ClickedRetryEvents: ($) => $.run(RetryIssueEvents.make(issueArgs($.props))),
		ClickedRetryPullRequests: ($) => $.run(RetryIssuePullRequests.make(issueArgs($.props))),
		ClickedRetryGrouping: ($) => $.run(RetryIssueGrouping.make(issueArgs($.props))),
		ClickedRetrySimilar: ($) => $.run(RetrySimilarIssues.make(issueArgs($.props))),
		ToggledSkippedFrames: ($, { fingerprintHash }) =>
			$.evolve({
				openSkippedFrames: $.model.openSkippedFrames.includes(fingerprintHash)
					? Arr.filter($.model.openSkippedFrames, (hash) => hash !== fingerprintHash)
					: [...$.model.openSkippedFrames, fingerprintHash],
			}),
		ToggledStackRow: ($, { key }) => {
			const stack = currentStack($)
			return $.evolve({
				...stack,
				stackToggles: stack.stackToggles.includes(key)
					? Arr.filter(stack.stackToggles, (toggled) => toggled !== key)
					: [...stack.stackToggles, key],
			})
		},
		ToggledRawStack: ($) => {
			const stack = currentStack($)
			return $.evolve({ ...stack, isShowingRawStack: !stack.isShowingRawStack })
		},
		ClickedSplitOut: ($, { fingerprintHash }) =>
			isGroupingBusy($.model)
				? $.model
				: $.evolve({ splittingHash: fingerprintHash, groupingError: null }).run(
						SplitOutFingerprint.make({ issueId: $.props.issueId, fingerprintHash }),
					),
		ClickedMergeSimilar: ($, { sourceIssueId }) =>
			isGroupingBusy($.model)
				? $.model
				: $.evolve({ mergingIssueId: sourceIssueId, groupingError: null }).run(
						MergeSimilarIssue.make({ issueId: $.props.issueId, sourceIssueId }),
					),
		// A split or merge that took: the issue and the tab read again.
		SucceededGroupingWrite: ($, { success }) =>
			$.evolve({ splittingHash: null, mergingIssueId: null }).run(
				toast("success", success),
				RefreshErrorIssue.make({}),
				RefreshIssueGrouping.make({}),
			),
		// The server's message lands beside the row it was for.
		FailedGroupingWrite: ($, { target, message }) =>
			$.evolve({ splittingHash: null, mergingIssueId: null, groupingError: { target, message } }),
		PickedOverflowItem: ($, { value }) =>
			Option.match(detailOf($.queries), {
				onNone: () => $.model,
				onSome: ({ issue }) => {
					switch (value) {
						case "prompt":
							return $.run(
								CopyIssueText.make({
									label: "Agent prompt",
									text: agentPromptFromIssue(issue),
									isPath: false,
								}),
							)
						case "fingerprint":
							return $.run(
								CopyIssueText.make({
									label: "Fingerprint",
									text: issue.fingerprintHash,
									isPath: false,
								}),
							)
						case "link":
							return $.run(
								CopyIssueText.make({
									label: "Issue link",
									text: `/errors/issues/${issue.id}`,
									isPath: true,
								}),
							)
						case "logs":
							return $.run(navigateTo(issueLogsHref(issue.serviceName, $.props.search)))
						case "rule": {
							const ruleId = ruleIdOf(issue)
							return ruleId === null
								? $.model
								: $.run(navigateTo(hrefOf(AppRoute.AlertRule({ ruleId, search: {} }))))
						}
						default:
							return $.model
					}
				},
			}),
		CompletedCopy: ($, { label, isOk }) =>
			$.run(isOk ? toast("success", copiedTitle(label)) : toast("error", copyFailedTitle(label))),
		ClickedCopyIssueId: ($) =>
			Option.match(detailOf($.queries), {
				onNone: () => $.model,
				onSome: ({ issue }) => {
					const generation = Num.increment($.model.issueIdCopyGeneration)
					return $.evolve({ issueIdCopyGeneration: generation }).run(
						CopyIssueId.make({ text: issue.id, generation }),
					)
				},
			}),
		CompletedCopyIssueId: ($, { generation, isOk }) =>
			generation !== $.model.issueIdCopyGeneration
				? $.model
				: $.evolve({ issueIdCopy: isOk ? "copied" : "error" }).run(
						HoldIssueIdCopy.make({ generation }),
					),
		ElapsedCopyHold: ($, { generation }) =>
			generation === $.model.issueIdCopyGeneration ? $.evolve({ issueIdCopy: "idle" }) : $.model,
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		Ignored: ($) => $.model,
	},
	subscriptions: ($) => {
		const state = pageStateOf($.queries)
		const windowNowMs = AsyncResult.isSuccess($.queries.window) ? $.queries.window.value.nowMs : 0
		return [
			reportBreadcrumbs(breadcrumbsOf(state)),
			// The issue rail is drawn while the issue loads and once it is in.
			reportRails(state._tag === "Loading" || state._tag === "Loaded" ? CONTEXT_RAIL : NO_RAILS),
			leaseClock(liveLeaseExpiry(state, $.model, windowNowMs)),
		]
	},
	view: (h, model) => {
		const state = pageStateOf(h.queries)
		const view = issueViewOf(h.props, model, h.queries)
		const rails = railSheetsOf(h.props, IssueMessage.ClosedRailSheet())
		const page = (() => {
			switch (state._tag) {
				case "Loading":
					return IssueSkeleton(h, view, rails)
				case "NotFound":
					return IssueNotFound(h)
				case "Failed":
					return DashboardPage(h, {}, [
						ErrorState(h, {
							failure: state.failure,
							title: "Couldn't load issue",
							onRetry: IssueMessage.ClickedRetry(),
						}),
					])
				case "Loaded":
					return IssueLoaded(h, view, state.detail, {
						rails,
						github: githubOf(
							AsyncResult.isSuccess(h.queries.githubStatus)
								? h.queries.githubStatus.value
								: null,
							AsyncResult.isSuccess(h.queries.pullRequests)
								? h.queries.pullRequests.value.suggestedRepository
								: null,
							model.attachRepository,
						),
					})
			}
		})()
		return h.div.class("contents").children(page)
	},
}

export const ErrorIssuePageNoDeps = IssueDef.make(issuePageImpl)
