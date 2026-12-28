/**
 * `/security/secrets` and `/security/iac` (Effect UI): one page per finding kind, the connected
 * repositories' latest scans and what they found. Every finding of the kind is read once; filters
 * run on the client.
 */
import * as Policy from "@maple/domain/policy"
import {
	RepoScanFindingKind,
	type RepoScanFindingStatus,
	type RepoScanFindingTriageStatus,
} from "@maple/domain/repo-scan"
import type { View } from "effect/ui"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { blurredControl, changedValue, init as fieldInit } from "@maple/views/kit/Field"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Clock, Duration, Effect, Option, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { appRequestsLayer, CloseRailSheet, toast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import {
	ListRepoScanFindings,
	ListRepoScanRepositories,
	ReadRepoScanClock,
} from "../../../queries/security-repo-scan"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { hasStopped, runningKeyOf } from "../kit/running-scans"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import {
	isScanPending,
	PAGE_ROWS,
	pageStateOf,
	reasonErrorOf,
	type RepoScanData,
	repositoriesOf,
	scanAvailableOf,
	scansKeyOf,
	selectedFindingOf,
	settlePendingScans,
	STATUS_FILTER_LABEL,
	unexpiredScans,
} from "./derive"
import {
	PollRepoScans,
	RefreshRepoScanFindings,
	RequestRepoScan,
	RetryRepoScan,
	RepoScanMessage as Msg,
	RepoScanModel,
	UpdateRepoScanFinding,
} from "./messages"
import { FindingsSection } from "./view-findings"
import { RepositoriesPanel, type RepoScanView } from "./view-repositories"
import { FindingSheet } from "./view-sheet"
import { Disabled, Footnote, NotConnected, RepoScanLoading } from "./view-states"

export const RepoScanProps = nativePageProps({ kind: RepoScanFindingKind })
type RepoScanProps = typeof RepoScanProps.Type

/** Outside the `securityPosture` rollout the page reads nothing: the endpoints would refuse it. */
const enabledArgs = (props: RepoScanProps) =>
	props.context.hasSecurityPosture === true ? { orgId: props.context.orgId } : undefined

const RepoScanDef = Html.component({
	name: "SecurityRepoScanPage",
	props: RepoScanProps,
	model: RepoScanModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) =>
				props.context.requiresSession && props.context.hasSecurityPosture === true
					? { orgId: props.context.orgId }
					: undefined,
		},
		clock: { query: ReadRepoScanClock, args: ({ props }) => enabledArgs(props) },
		repositories: { query: ListRepoScanRepositories, args: ({ props }) => enabledArgs(props) },
		findings: {
			query: ListRepoScanFindings,
			args: ({ props }) => {
				const args = enabledArgs(props)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(args), (args) => ({ ...args, kind: props.kind })),
				)
			},
		},
	},
})

type Impl = Parameters<typeof RepoScanDef.make>[0]
type Queries = Parameters<Parameters<typeof RepoScanDef.view>[0]>[0]["queries"]

const dataOf = (props: RepoScanProps, queries: Pick<Queries, "repositories" | "findings">): RepoScanData => ({
	kind: props.kind,
	isEnabled: props.context.hasSecurityPosture === true,
	repositories: queries.repositories,
	findings: queries.findings,
})

/** The viewer's grants: every one in self-hosted mode, none until the session answers. */
const grantsOf = (props: RepoScanProps, queries: Pick<Queries, "grants">): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

const nowOf = (queries: Pick<Queries, "clock">) =>
	AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0

const TRIAGE_TOAST = {
	open: "Finding reopened",
	dismissed: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.dismissed)}`,
	accepted_risk: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.accepted_risk)}`,
} satisfies Record<RepoScanFindingTriageStatus, string>

const triageStatusOf = (status: RepoScanFindingStatus): RepoScanFindingTriageStatus =>
	status === "fixed" ? "open" : status

/** While a scan is pending or running, the repositories are read every 5 s. */
const SCAN_POLL = Duration.seconds(5)

const FAILED_TITLE = {
	secret: "Couldn't load secret scans",
	misconfiguration: "Couldn't load infrastructure scans",
} as const

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryRepoScan.make({})),
	ClickedScanNow: ($, { repositoryId }) =>
		isScanPending($.model, repositoryId) || !Policy.can(grantsOf($.props, $.queries), "security:manage")
			? $.model
			: $.evolve({ requestingScans: (ids) => [...ids, repositoryId] }).run(
					RequestRepoScan.make({ repositoryId }).pipe(
						Command.match({
							onSuccess: () => Msg.SucceededScanRequest({ repositoryId }),
							onFailure: (failure) => Msg.FailedScanRequest({ repositoryId, failure }),
						}),
					),
				),
	SucceededScanRequest: ($, { repositoryId }) => {
		const data = dataOf($.props, $.queries)
		const repository = Option.getOrUndefined(
			Arr.findFirst(repositoriesOf(data), (entry) => entry.id === repositoryId),
		)
		const pending = {
			repositoryId,
			requestedAtMs: nowOf($.queries),
			previousScanId: repository?.latestScan?.id ?? null,
		}
		return $.evolve({
			requestingScans: Arr.filter((id) => id !== repositoryId),
			pendingScans: (scans) => [...scans, pending],
		}).run(toast("success", "Scan queued", repository?.fullName ?? ""))
	},
	FailedScanRequest: ($, { repositoryId, failure }) =>
		$.evolve({ requestingScans: Arr.filter((id) => id !== repositoryId) }).run(
			toast("error", failure.title, failure.message),
		),
	TickedScanPoll: ($, { nowMs }) => {
		const pendingScans = unexpiredScans($.model.pendingScans, nowMs)
		const next = $.evolve({ pendingScans })
		const isRunning = runningKeyOf(repositoriesOf(dataOf($.props, $.queries)), nowMs) !== ""
		return pendingScans.length === 0 && !isRunning ? next : next.run(PollRepoScans.make({}))
	},
	// A finished scan changes the findings, so they are read again.
	SawScans: ($) => {
		const repositories = repositoriesOf(dataOf($.props, $.queries))
		const { pending, hasSettled } = settlePendingScans($.model.pendingScans, repositories)
		const runningScans = runningKeyOf(repositories, nowOf($.queries))
		const next = $.evolve({ pendingScans: pending, runningScans })
		return hasSettled || hasStopped($.model.runningScans, runningScans)
			? next.run(RefreshRepoScanFindings.make({}))
			: next
	},
	PickedStatus: ($, { value }) => $.evolve({ status: value, shownRows: PAGE_ROWS }),
	PickedRepository: ($, { value }) => $.evolve({ repository: value, shownRows: PAGE_ROWS }),
	ClickedShowMoreRows: ($) => $.evolve({ shownRows: (rows) => Num.sum(rows, PAGE_ROWS) }),
	ClickedFinding: ($, { findingId }) =>
		$.evolve({ selectedId: findingId, reason: fieldInit(), isReasonSubmitted: false, isSheetOpen: true }),
	ClosedSheet: ($) => $.evolve({ isSheetOpen: false }),
	ChangedReason: ($, { value }) => $.evolve({ reason: (reason) => changedValue(reason, value) }),
	BlurredReason: ($) => $.evolve({ reason: blurredControl }),
	ClickedTriage: ($, { status }) => {
		const finding = selectedFindingOf(dataOf($.props, $.queries), $.model)
		const canManage = Policy.can(grantsOf($.props, $.queries), "security:manage")
		if (finding === null || !canManage || $.model.savingStatus !== null) return $.model
		const reason = Str.trim($.model.reason.value)
		// Reopening needs no reason; setting a finding aside does.
		if (status !== "open" && reasonErrorOf(reason) !== null) return $.evolve({ isReasonSubmitted: true })
		return $.evolve({ isReasonSubmitted: true, savingStatus: status }).run(
			UpdateRepoScanFinding.make({ findingId: finding.id, status, reason }).pipe(
				Command.match({
					onSuccess: (saved) => Msg.SucceededTriage({ finding: saved }),
					onFailure: (failure) => Msg.FailedTriage({ failure }),
				}),
			),
		)
	},
	SucceededTriage: ($, { finding }) =>
		$.evolve({ savingStatus: null, isReasonSubmitted: false, reason: fieldInit() }).run(
			toast("success", TRIAGE_TOAST[triageStatusOf(finding.status)], finding.title),
		),
	FailedTriage: ($, { failure }) =>
		$.evolve({ savingStatus: null }).run(toast("error", failure.title, failure.message)),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}

const body = (h: Html.H<Msg>, view: RepoScanView): ReadonlyArray<View.Content<Msg>> => {
	const state = pageStateOf(view.data)
	const kind = view.data.kind
	switch (state._tag) {
		case "Disabled":
			return [Disabled(h, kind)]
		case "Loading":
			return [RepoScanLoading(h)]
		case "Failed":
			return [
				ErrorState(h, {
					failure: state.failure,
					title: FAILED_TITLE[kind],
					onRetry: Msg.ClickedRetry(),
				}),
			]
		case "NotConnected":
			return [NotConnected(h, kind)]
		case "Ready":
			return [
				VStack(h, { gap: "4" }).children(
					scanAvailableOf(view.data)
						? null
						: Typography(h, { size: "sm", tone: "warning", as: "p" }).children(
								"Repository scans do not run on this deployment, so these results are not updated.",
							),
					RepositoriesPanel(h, view, state.repositories),
					FindingsSection(h, view, state),
					Footnote(h, kind),
				),
			]
	}
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const data = dataOf(props, queries)
	const repoView: RepoScanView = {
		data,
		model,
		grants: grantsOf(props, queries),
		clock: { nowMs: nowOf(queries), timeZone: props.context.timeZone },
	}
	return SecurityLayout(
		h,
		{
			...securityRailFlags(props.context),
			source: props.kind === "secret" ? "secrets" : "iac",
			overlay: [FindingSheet(h, repoView)],
			rails: railSheetsOf(props, Msg.ClosedRailSheet()),
		},
		body(h, repoView),
	)
}

const subscriptions: Impl["subscriptions"] = ($) => {
	const data = dataOf($.props, $.queries)
	const scans = scansKeyOf(data)
	const isScanning =
		$.model.pendingScans.length > 0 || runningKeyOf(repositoriesOf(data), nowOf($.queries)) !== ""
	return [
		reportBreadcrumbs(breadcrumbsOf($.props.kind === "secret" ? "secrets" : "iac")),
		reportRails(SECURITY_RAIL),
		isScanning &&
			Subscription.make("scanPoll", true, () =>
				pollTicks(SCAN_POLL).pipe(
					Stream.mapEffect(() =>
						Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedScanPoll({ nowMs })),
					),
				),
			),
		Subscription.make("scans", scans, () => Stream.make(Msg.SawScans())),
	]
}

/** The page entered with `seed` over its entry Model, for tests and labs. */
export const seededRepoScanPage = (seed: Partial<RepoScanModel> = {}) =>
	RepoScanDef.make({
		init: ($) =>
			$.set({
				status: "open",
				repository: "all",
				shownRows: PAGE_ROWS,
				requestingScans: [],
				pendingScans: [],
				runningScans: "",
				selectedId: null,
				isSheetOpen: false,
				reason: fieldInit(),
				isReasonSubmitted: false,
				savingStatus: null,
				...seed,
			}),
		update,
		subscriptions,
		view,
	})

export const RepoScanPageNoDeps = seededRepoScanPage()

/** The page with its reads and writes. */
export const RepoScanPage = RepoScanPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		ReadRepoScanClock.layer,
		ListRepoScanRepositories.layer,
		ListRepoScanFindings.layer,
		RetryRepoScan.layer,
		PollRepoScans.layer,
		RefreshRepoScanFindings.layer,
		RequestRepoScan.layer,
		UpdateRepoScanFinding.layer,
		...appRequestsLayer,
	]),
)
