// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * GitHub's card on `/integrations?integration=github`, as `page/integrations/github-provider` and
 * `update-github`: the account picker (held by the page's connect flow), the feature switches, the
 * repositories with their tracked branches, a 3 s status poll while anything settles, and 10 s of
 * it after a branch change queues a backfill.
 */
import { githubFlowSpec } from "./github-flow"
import { GithubFlowView } from "./github-flow-steps"
import { reportFlow } from "../../sources/connect/flow"
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import type { GithubAuditCategoryId } from "@maple/domain/github-audit"
import { Number as Num, Array as Arr, Duration, Effect, Stream } from "effect"
import { countLabel } from "@maple/ui/lib/format"
import { pollTicks, whenPresent } from "../../../data/poll"
import { successOf } from "../../infra-integrations/model/kit/success-of"
import { toast } from "../../../app-requests"
import { GithubStatus } from "../../../queries/integrations"
import { DisconnectDialog, IntegrationStatusCard } from "../detail/IntegrationCard"
import {
	canManageOf,
	disconnectStateOf,
	type ProviderCardEvent,
	ProviderCardEvents,
	ProviderCardProps,
} from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { keyedOf } from "../statuses"
import { RepoDialogs } from "./github-branches"
import {
	auditCategoryOf,
	auditLogOf,
	ciTracesOf,
	DeleteGithubRepository,
	GithubCardMessage as Msg,
	GithubCardModel,
	initGithubCard,
	isPolling,
	repoOf,
	reviewPicksOf,
	SetGithubAuditCategory,
	SetGithubAuditLog,
	SetGithubCiTraces,
	SetGithubPrReviewMany,
	SetGithubTrackedBranch,
	SpinGithubRefresh,
	TrackReviewReposToggled,
	trackedBranchOf,
} from "./github-model"
import { ByState, Loading, reviewLockOf } from "./github-view"

export { GithubCardMessage } from "./github-model"

/** A branch change that queued a backfill re-reads every 3 s for this long. */
const FORCE_POLL_WINDOW = Duration.seconds(10)

export const GithubCardDef = Html.component({
	name: "GithubCard",
	props: ProviderCardProps,
	model: GithubCardModel,
	message: Msg,
	events: ProviderCardEvents,
	queries: { status: { query: GithubStatus, args: ({ props }) => ({ orgId: props.orgId }) } },
})

type Impl = Parameters<typeof GithubCardDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ToggledCiTraces: unknown }>["ToggledCiTraces"]>[0]

const statusOf = ($: Pick<Step, "queries">) => successOf(keyedOf($.queries.status).data)

const reread = RetryStatuses.make({ names: ["github"] })
const without = <A extends { readonly repoId: string }>(entries: ReadonlyArray<A>, repoId: string) =>
	Arr.filter(entries, (entry) => entry.repoId !== repoId)

const withCategory = (
	model: GithubCardModel,
	id: GithubAuditCategoryId,
	entry: Readonly<{ enabled: boolean; isSaving: boolean }> | null,
) => [
	...Arr.filter(model.auditCategories, (other) => other.id !== id),
	...(entry === null ? [] : [{ id, ...entry }]),
]

/** The current branch closes the popover; another asks for confirmation first. */
const clickedBranch = (
	$: Step,
	repoId: GithubCardModel["savingBranches"][number]["repoId"],
	branch: string,
) => {
	const repo = repoOf(statusOf($), repoId)
	if (repo === undefined) return $
	if (branch === trackedBranchOf($.model, repo)) return $.evolve({ branchRepo: null })
	return $.evolve({ pendingBranch: { repoId, branch }, isBranchDialogOpen: true })
}

const isSavingPending = (model: GithubCardModel) => {
	const pending = model.pendingBranch
	return pending !== null && Arr.some(model.savingBranches, (entry) => entry.repoId === pending.repoId)
}

const update: Impl["update"] = {
	ClickedConnect: ($) => $.emit(ProviderCardEvents.ClickedConnect()),
	ClickedInstallApp: ($) => $.emit(ProviderCardEvents.ClickedInstallApp()),
	ClickedSelectInstallation: ($, { installationId }) =>
		$.emit(ProviderCardEvents.ClickedSelectInstallation({ installationId })),
	ClickedDisconnect: ($) => $.emit(ProviderCardEvents.ClickedDisconnect()),
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
	ClosedDisconnect: ($) => $.emit(ProviderCardEvents.ClosedDisconnect()),
	ConfirmedDisconnect: ($) => $.emit(ProviderCardEvents.ConfirmedDisconnect()),
	ClickedRefresh: ($) => {
		const version = Num.increment($.model.refreshVersion)
		return $.evolve({ isRefreshing: true, refreshVersion: version }).run(
			reread,
			SpinGithubRefresh.make({ version }),
		)
	},
	CompletedRefreshSpin: ($, { version }) =>
		version === $.model.refreshVersion ? $.evolve({ isRefreshing: false }) : $,
	ToggledReviewRepo: ($, { repoId }) => {
		if ($.model.isSavingReview) return $
		const picks = reviewPicksOf($.model, statusOf($))
		return $.evolve({
			reviewPicks: Arr.contains(picks, repoId)
				? Arr.filter(picks, (id) => id !== repoId)
				: Arr.append(picks, repoId),
		})
	},
	ClickedReviewRepos: ($) => {
		const picks = reviewPicksOf($.model, statusOf($))
		if (
			$.model.isSavingReview ||
			reviewLockOf($.props) !== undefined ||
			!Arr.isReadonlyArrayNonEmpty(picks)
		)
			return $
		return $.evolve({ isSavingReview: true }).run(
			SetGithubPrReviewMany.make({ repositoryIds: picks }).pipe(
				Command.match({
					onSuccess: (count) => Msg.CompletedReviewRepos({ count, failure: null }),
					onFailure: (failure) => Msg.CompletedReviewRepos({ count: picks.length, failure }),
				}),
				Command.afterRefetch("10 seconds"),
			),
		)
	},
	// A lost response can follow a committed write, so a failure re-reads the status too.
	CompletedReviewRepos: ($, { count, failure }) =>
		failure !== null
			? // Keep the ticks so a retry needs no rebuilding.
				$.evolve({ isSavingReview: false }).run(
					toast("error", "Couldn't turn on code review.", failure.message),
					reread,
					TrackReviewReposToggled.make({ count, outcome: "failed" }),
				)
			: $.evolve({ isSavingReview: false, reviewPicks: null }).run(
					toast(
						"success",
						`Maple reviews pull requests on ${countLabel(count, "repository", "repositories")}`,
					),
					TrackReviewReposToggled.make({ count, outcome: "saved" }),
				),
	// Each switch flips on screen at once and saves; a second toggle waits for the first save.
	ToggledCiTraces: ($) => {
		if ($.model.isSavingCiTraces || !canManageOf($.props)) return $
		const status = statusOf($)
		const enabled = !ciTracesOf($.model, status)
		return $.evolve({
			ciTraces: enabled,
			ciTracesServer: status?.ciTracesEnabled ?? true,
			isSavingCiTraces: true,
		}).run(
			SetGithubCiTraces.make({ enabled }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedCiTraces({ enabled, failure: null }),
					onFailure: (failure) => Msg.CompletedCiTraces({ enabled, failure }),
				}),
				Command.afterRefetch("10 seconds"),
			),
		)
	},
	// The re-read already landed on a success: the server's value takes over.
	CompletedCiTraces: ($, { enabled, failure }) => {
		const settled = $.evolve({ isSavingCiTraces: false, ciTraces: null, ciTracesServer: null })
		return failure !== null
			? settled.run(toast("error", "Couldn't change CI traces and logs.", failure.message))
			: settled.run(
					toast(
						"success",
						enabled
							? "GitHub Actions runs will show up as traces and logs"
							: "CI traces and logs turned off",
					),
				)
	},
	ToggledAuditLog: ($) => {
		if ($.model.isSavingAuditLog || !canManageOf($.props)) return $
		const status = statusOf($)
		const enabled = !auditLogOf($.model, status)
		return $.evolve({
			auditLog: enabled,
			auditLogServer: status?.auditLogEnabled ?? true,
			isSavingAuditLog: true,
		}).run(
			SetGithubAuditLog.make({ enabled }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedAuditLog({ enabled, failure: null }),
					onFailure: (failure) => Msg.CompletedAuditLog({ enabled, failure }),
				}),
				Command.afterRefetch("10 seconds"),
			),
		)
	},
	// A lost response can follow a committed write, so a failure re-reads the status too.
	CompletedAuditLog: ($, { enabled, failure }) => {
		const settled = $.evolve({ isSavingAuditLog: false, auditLog: null, auditLogServer: null })
		return failure !== null
			? settled.run(toast("error", "Couldn't change the audit log.", failure.message), reread)
			: settled.run(
					toast(
						"success",
						enabled
							? "GitHub changes will show up in the audit log"
							: "GitHub audit log turned off",
					),
				)
	},
	ToggledAuditCategory: ($, { id }) => {
		const saving = Arr.some($.model.auditCategories, (entry) => entry.id === id && entry.isSaving)
		if (saving || !canManageOf($.props)) return $
		const enabled = !auditCategoryOf($.model, statusOf($), id)
		return $.evolve({ auditCategories: withCategory($.model, id, { enabled, isSaving: true }) }).run(
			SetGithubAuditCategory.make({ id, enabled }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedAuditCategory({ id, enabled, failure: null }),
					onFailure: (failure) => Msg.CompletedAuditCategory({ id, enabled, failure }),
				}),
				Command.afterRefetch("10 seconds"),
			),
		)
	},
	CompletedAuditCategory: ($, { id, failure }) => {
		const settled = $.evolve({ auditCategories: withCategory($.model, id, null) })
		return failure === null
			? settled
			: settled.run(toast("error", "Couldn't change that audit category.", failure.message), reread)
	},
	TickedPoll: ($) => $.run(reread),
	EndedForcePoll: ($, { version }) =>
		version === $.model.forcePollVersion ? $.evolve({ isForcePolling: false }) : $,
	ClickedRepoDelete: ($, { repoId }) => $.evolve({ repoToDelete: repoId, isDeleteOpen: true }),
	// Escape and Cancel wait for a delete in flight.
	ClosedRepoDelete: ($) => ($.model.deletingRepo !== null ? $ : $.evolve({ isDeleteOpen: false })),
	ConfirmedRepoDelete: ($) => {
		const repoId = $.model.repoToDelete
		if (repoId === null || $.model.deletingRepo !== null) return $
		return $.evolve({ deletingRepo: repoId }).run(
			DeleteGithubRepository.make({ repoId }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedRepoDelete({ repoId, failure: null }),
					onFailure: (failure) => Msg.CompletedRepoDelete({ repoId, failure }),
				}),
			),
		)
	},
	// `repoToDelete` stays: the closing dialog still names the repository.
	CompletedRepoDelete: ($, { repoId, failure }) => {
		const fullName = repoOf(statusOf($), repoId)?.fullName ?? ""
		const closed = $.evolve({ deletingRepo: null, isDeleteOpen: false })
		return failure === null
			? closed.run(toast("success", `Deleted ${fullName} from Maple`), reread)
			: closed.run(toast("error", `Couldn't delete ${fullName}`, failure.message))
	},
	// Another row's popover starts with an empty search.
	ChangedBranchOpen: ($, { repoId, open }) =>
		open
			? $.evolve({
					branchRepo: repoId,
					branchQuery: $.model.branchRepo === repoId ? $.model.branchQuery : "",
				})
			: $.model.branchRepo === repoId
				? $.evolve({ branchRepo: null })
				: $,
	ChangedBranchQuery: ($, { value }) => $.evolve({ branchQuery: value }),
	ClickedBranch: ($, { repoId, branch }) => clickedBranch($, repoId, branch),
	ClosedBranchDialog: ($) =>
		isSavingPending($.model) ? $ : $.evolve({ isBranchDialogOpen: false, pendingBranch: null }),
	// Optimistic; the dialog stays open, its confirm pending, until the save answers.
	ConfirmedBranch: ($) => {
		const pending = $.model.pendingBranch
		if (pending === null || isSavingPending($.model)) return $
		return $.evolve({ savingBranches: [...$.model.savingBranches, pending] }).run(
			SetGithubTrackedBranch.make(pending).pipe(
				Command.match({
					onSuccess: (backfillQueued) =>
						Msg.CompletedTrackedBranch({ ...pending, backfillQueued, failure: null }),
					onFailure: (failure) =>
						Msg.CompletedTrackedBranch({ ...pending, backfillQueued: false, failure }),
				}),
			),
		)
	},
	CompletedTrackedBranch: ($, { repoId, branch, backfillQueued, failure }) => {
		const isPending = $.model.pendingBranch?.repoId === repoId
		const closed = $.evolve({
			savingBranches: without($.model.savingBranches, repoId),
			...(isPending && { isBranchDialogOpen: false }),
			...($.model.branchRepo === repoId && { branchRepo: null }),
		})
		if (failure !== null)
			return closed.run(toast("error", "Couldn't change tracked branch", failure.message))
		if (!backfillQueued) return closed.run(reread)
		return closed
			.evolve({ isForcePolling: true, forcePollVersion: Num.increment($.model.forcePollVersion) })
			.run(toast("success", `Now tracking ${branch}, re-syncing commits…`), reread)
	},
}

/** The 3 s poll while it is on; it pauses with the tab and catches up on return. */
const poll = (isOn: boolean) =>
	Subscription.make("github-poll", isOn ? "on" : "", (key) =>
		key === "" ? Stream.empty : Stream.map(pollTicks("3 seconds"), () => Msg.TickedPoll()),
	)

/** The window's end: one last read once the tab is back, then the poll may stop. */
const forcePollEnd = (version: number) =>
	Stream.fromEffect(Effect.sleep(FORCE_POLL_WINDOW)).pipe(
		Stream.flatMap(() => whenPresent()),
		Stream.flatMap(() => Stream.make(Msg.TickedPoll(), Msg.EndedForcePoll({ version }))),
	)

export const githubCardImpl: Impl = {
	init: ($) => $.set(initGithubCard()),
	update,
	subscriptions: ($) => [
		reportFlow(
			$.props.flow === undefined
				? null
				: githubFlowSpec({ props: $.props, model: $.model, status: statusOf($) }),
			(spec) => Msg.ReportedFlow({ spec }),
		),
		poll(isPolling($.model, successOf(keyedOf($.queries.status).data), $.props.isAttemptOut)),
		Subscription.make(
			"github-force-poll",
			$.model.isForcePolling ? $.model.forcePollVersion : 0,
			(version) => (version === 0 ? Stream.empty : forcePollEnd(version)),
		),
	],
	view: (h, model) => {
		const { props, queries } = h
		const status = successOf(keyedOf(queries.status).data)
		if (props.flow !== undefined) return GithubFlowView(h, props.flow.stage, { props, model, status })
		return h.div.class("contents").children(
			IntegrationStatusCard(h, keyedOf(queries.status), {
				failureTitle: "Couldn't load the GitHub integration",
				render: (data) => ByState(h, props, model, data),
				loading: () => Loading(h),
				onRetry: Msg.ClickedRefresh(),
			}),
			DisconnectDialog(
				h,
				"github",
				disconnectStateOf<Msg>(props, {
					onClose: Msg.ClosedDisconnect(),
					onConfirm: Msg.ConfirmedDisconnect(),
				}),
			),
			...RepoDialogs(h, model, status),
		)
	},
}

export const GithubCard = GithubCardDef.make(githubCardImpl)

export const mountGithubCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => GithubCard(h, { key: "github-card", props, onEmit: onEvent })
