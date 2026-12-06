// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/security/code` and its tabs (Overview, Findings, Runs) as one Effect UI page per org: a tab
 * change keeps the instance, so the targets, runs and findings one tab read serve the next.
 */
import * as Policy from "@maple/domain/policy"
import type { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Clock, Duration, Effect, Option, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import type { SeverityBucket } from "../kit/findings"
import { AppRoute, hrefOf } from "../../../../route"
import { SecurityFindingsSearch, SecurityRunsSearch } from "../../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { GithubStatus } from "../../../queries/integrations"
import {
	GetSecurityLatestRuns,
	GetSecuritySettings,
	ListAllSecurityFindings,
	ListAllSecurityTargetRuns,
	ListSecurityRuns,
	ListSecurityTargets,
} from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { AddTargetDialog as DefaultAddTargetDialog, makeAddTargetDialog } from "../kit/AddTargetDialog"
import { type AddTargetModel, CreateSecurityTarget, StartFirstRun } from "../kit/add-target-form"
import { GateState } from "../kit/CodeParts"
import {
	makeSpendSettingsDialog,
	SaveSecuritySettings,
	SpendSettingsDialog as DefaultSpendSettingsDialog,
	type SpendSettingsModel,
} from "../kit/SpendSettingsDialog"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import {
	activeRepositoriesOf,
	latestRunFor,
	pageGateOf,
	runningRuns,
	settingsOf,
	type TabsData,
	targetsOf,
} from "./derive"
import {
	PollRuns,
	ReadSecurityClock,
	RefreshFinished,
	RetryTabs,
	StartSecurityRun,
	Tab,
	TabsMessage as Msg,
	TabsModel,
	type TabsView,
	WaitSecuritySearchDebounce,
} from "./messages"
import { FindingsBody } from "./view-findings"
import { AddTargetButton, OverviewActions, OverviewBody } from "./view-overview"
import { RunsBody, StartRunAction } from "./view-runs"

export const TabsProps = nativePageProps({
	tab: Tab,
	findingsSearch: SecurityFindingsSearch,
	runsSearch: SecurityRunsSearch,
})
type TabsProps = typeof TabsProps.Type

const orgArgs = (props: TabsProps) => ({ orgId: props.context.orgId })
/** The audit reads, only for an org in the `securityAudit` rollout: the API refuses the rest with a 403. */
const auditArgs = (props: TabsProps) => (props.context.hasSecurityAudit ? orgArgs(props) : undefined)

const TabsDef = Html.component({
	name: "SecurityCodeTabsPage",
	props: TabsProps,
	model: TabsModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? orgArgs(props) : undefined),
		},
		targets: { query: ListSecurityTargets, args: ({ props }) => auditArgs(props) },
		runs: { query: ListSecurityRuns, args: ({ props }) => auditArgs(props) },
		settings: { query: GetSecuritySettings, args: ({ props }) => auditArgs(props) },
		githubStatus: { query: GithubStatus, args: ({ props }) => auditArgs(props) },
		// Findings and each target's own runs are read once the targets are in.
		findings: {
			query: ListAllSecurityFindings,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.targets)
					? {
							...orgArgs(props),
							targetIds: Arr.map(queries.targets.value.targets, (target) => target.id),
						}
					: undefined,
		},
		targetRuns: {
			query: ListAllSecurityTargetRuns,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.targets)
					? {
							...orgArgs(props),
							targetIds: Arr.map(queries.targets.value.targets, (target) => target.id),
						}
					: undefined,
		},
		// Each target's latest run, for its coverage, once its runs are in.
		latestRuns: {
			query: GetSecurityLatestRuns,
			args: ({
				props,
				queries,
			}): { orgId: string; runIds: ReadonlyArray<SecurityAuditRunId> } | undefined => {
				if (!AsyncResult.isSuccess(queries.targets) || AsyncResult.isInitial(queries.runs))
					return undefined
				// Every read but this one: touching `latestRuns` here would read it from its own args.
				const data: TabsData = dataOf(
					props,
					{
						targets: queries.targets,
						runs: queries.runs,
						targetRuns: queries.targetRuns,
						findings: queries.findings,
						githubStatus: queries.githubStatus,
						settings: queries.settings,
					},
					0,
				)
				const runIds = Arr.flatMap(targetsOf(data), (target) =>
					Option.toArray(Option.fromUndefinedOr(latestRunFor(data, target.id)?.id)),
				)
				return runIds.length === 0 ? undefined : { ...orgArgs(props), runIds }
			},
		},
	},
})

type DataQueries = Pick<
	TabsData,
	"targets" | "runs" | "targetRuns" | "findings" | "githubStatus" | "settings"
> &
	Partial<Pick<TabsData, "latestRuns">>

/** The tabs' reads as the derive functions take them. */
const dataOf = (props: TabsProps, queries: DataQueries, nowMs: number): TabsData => ({
	nowMs,
	findingsSearch: props.findingsSearch,
	runsSearch: props.runsSearch,
	targets: queries.targets,
	runs: queries.runs,
	targetRuns: queries.targetRuns,
	findings: queries.findings,
	latestRuns: queries.latestRuns ?? AsyncResult.initial(),
	githubStatus: queries.githubStatus,
	settings: queries.settings,
})

/** The viewer's grants: every one in self-hosted mode, none until the session answers. */
const grantsOf = (
	props: TabsProps,
	queries: Readonly<{ grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null, unknown> }>,
): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

const draftQuery = (draft: string): string | undefined => Str.trim(draft) || undefined

const findingsUrl = (search: SecurityFindingsSearch) => hrefOf(AppRoute.SecurityCodeFindings({ search }))

/** The URL's filters with the search box as typed: a filter change does not wait out the debounce. */
const searchWithDraft = (search: SecurityFindingsSearch, draft: string): SecurityFindingsSearch => {
	const { q: _q, ...rest } = search
	const q = draftQuery(draft)
	return q === undefined ? rest : { ...rest, q }
}

/** `all` clears the param, so the URL only carries what narrows the list. */
const withTarget = (search: SecurityFindingsSearch, value: string): SecurityFindingsSearch => {
	const { target: _dropped, ...rest } = search
	return value === "all" ? rest : { ...rest, target: value }
}

const go = (url: string, isReplace = false) => Navigate.make({ url, isReplace })

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const runUrl = (runId: SecurityAuditRunId) => hrefOf(AppRoute.SecurityRun({ runId }))

/** While a run is in progress the runs list is read again every 15 s, and stops once none is. */
const POLL = Duration.seconds(15)
/** The clock is read every minute, so elapsed times and this month's spend move. */
const CLOCK = Duration.minutes(1)

const without = (held: ReadonlyArray<SeverityBucket>, bucket: SeverityBucket) =>
	Arr.filter(held, (each) => each !== bucket)

/** Dialog forms a test or lab opens part filled in. */
export type DialogSeeds = Readonly<{
	addTarget?: Partial<AddTargetModel> | undefined
	spend?: Partial<SpendSettingsModel> | undefined
}>

/**
 * The page entered with `seed` over a fresh model, its dialogs over `dialogs`, for tests and labs.
 * `isClockFixed` keeps the seeded clock, so a lab over fixed-time fixtures reads as its baselines.
 */
export const makeTabsPage = (
	seed: Partial<TabsModel> = {},
	dialogs: DialogSeeds = {},
	isClockFixed = false,
) => {
	const AddTargetDialog =
		dialogs.addTarget === undefined ? DefaultAddTargetDialog : makeAddTargetDialog(dialogs.addTarget)
	const SpendSettingsDialog =
		dialogs.spend === undefined ? DefaultSpendSettingsDialog : makeSpendSettingsDialog(dialogs.spend)
	return TabsDef.make({
		init: ($) =>
			$.set({
				nowMs: 0,
				startingTargetId: null,
				isAddTargetOpen: false,
				isSpendOpen: false,
				dialogGeneration: 0,
				searchDraft: $.props.findingsSearch.q ?? "",
				searchGeneration: 0,
				// Disproved findings start folded, unless the URL asked to show them.
				collapsed: $.props.findingsSearch.rejected === true ? [] : ["rejected"],
				liveRunIds: [],
				...seed,
			}).run(...(isClockFixed ? [] : [ReadSecurityClock.make({})])),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			TickedPoll: ($) => $.run(PollRuns.make({})),
			SawLiveRuns: ($, { runIds }) => {
				const finished = Arr.filter($.model.liveRunIds, (id) => !Arr.contains(runIds, id))
				const next = $.evolve({ liveRunIds: runIds })
				return finished.length === 0 ? next : next.run(RefreshFinished.make({}))
			},
			// The draft follows the URL unless it already says the same thing (trailing spaces).
			ChangedRouteQuery: ($, { q }) =>
				draftQuery($.model.searchDraft) === (q === "" ? undefined : q)
					? $.model
					: $.evolve({ searchDraft: q }),
			ChangedRouteRejected: ($, { rejected }) =>
				rejected ? $.evolve({ collapsed: without($.model.collapsed, "rejected") }) : $.model,
			ClickedRetry: ($) => $.run(RetryTabs.make({})),
			ClickedAddTarget: ($) =>
				$.evolve({ isAddTargetOpen: true, dialogGeneration: $.model.dialogGeneration + 1 }),
			ClosedAddTarget: ($) => $.evolve({ isAddTargetOpen: false }),
			AddedTarget: ($, { target, run }) =>
				$.evolve({ isAddTargetOpen: false }).run(
					run === null
						? toast("success", `${target.repository} added`, "Start a run from the Runs tab.")
						: Navigate.make({
								url: runUrl(run.id),
								isReplace: false,
								toast: {
									type: "success",
									title: `${target.repository} added`,
									description: "The first run has started.",
								},
							}),
				),
			AddedTargetWithoutRun: ($, { target, failure }) =>
				$.evolve({ isAddTargetOpen: false }).run(
					toast(
						"error",
						`${target.repository} added, but the first run did not start`,
						failure.message,
					),
				),
			ClickedSpendAndModels: ($) =>
				AsyncResult.isSuccess($.queries.settings)
					? $.evolve({ isSpendOpen: true, dialogGeneration: $.model.dialogGeneration + 1 })
					: $.model,
			ClosedSpend: ($) => $.evolve({ isSpendOpen: false }),
			SavedSpend: ($) =>
				$.evolve({ isSpendOpen: false }).run(
					toast(
						"success",
						"Spend & models saved",
						"New runs use them; running audits check the limit before each agent.",
					),
				),
			ClickedStartRun: ($, { targetId }) =>
				$.model.startingTargetId !== null
					? $.model
					: $.evolve({ startingTargetId: targetId }).run(
							StartSecurityRun.make({ targetId }).pipe(
								Command.match({
									onSuccess: (run) => Msg.SucceededStartRun({ run }),
									onFailure: (failure) => Msg.FailedStartRun({ failure }),
								}),
							),
						),
			SucceededStartRun: ($, { run }) => $.evolve({ startingTargetId: null }).run(go(runUrl(run.id))),
			FailedStartRun: ($, { failure }) =>
				$.evolve({ startingTargetId: null }).run(toast("error", failure.title, failure.message)),
			ChangedSearchDraft: ($, { value }) => {
				const searchGeneration = $.model.searchGeneration + 1
				return $.evolve({ searchDraft: value, searchGeneration }).run(
					WaitSecuritySearchDebounce.make({ generation: searchGeneration }),
				)
			},
			ElapsedSearchDebounce: ($, { generation }) => {
				const q = draftQuery($.model.searchDraft)
				const search = $.props.findingsSearch
				if (generation !== $.model.searchGeneration || $.props.tab !== "findings" || q === search.q)
					return $.model
				return $.run(go(findingsUrl(searchWithDraft(search, $.model.searchDraft)), true))
			},
			PickedStatus: ($, { status }) => {
				const { status: _status, ...rest } = searchWithDraft(
					$.props.findingsSearch,
					$.model.searchDraft,
				)
				// Open is the default, so the URL only carries another status.
				return $.run(go(findingsUrl(status === "open" ? rest : { ...rest, status })))
			},
			PickedTarget: ($, { value }) =>
				$.run(
					go(
						findingsUrl(
							withTarget(searchWithDraft($.props.findingsSearch, $.model.searchDraft), value),
						),
					),
				),
			PickedRunsTarget: ($, { value }) =>
				$.run(
					go(
						hrefOf(
							AppRoute.SecurityCodeRuns({ search: value === "all" ? {} : { target: value } }),
						),
					),
				),
			ToggledShowRejected: ($) => {
				const { rejected: _rejected, ...rest } = searchWithDraft(
					$.props.findingsSearch,
					$.model.searchDraft,
				)
				return $.run(
					go(
						findingsUrl(
							$.props.findingsSearch.rejected === true ? rest : { ...rest, rejected: true },
						),
					),
				)
			},
			ClickedClearFilters: ($) => {
				const status = $.props.findingsSearch.status
				return $.evolve({ searchDraft: "" }).run(
					go(findingsUrl(status === undefined ? {} : { status })),
				)
			},
			PickedSeverity: ($, { bucket }) => {
				if (bucket === "rejected") return $.model
				const { severity: _severity, ...rest } = searchWithDraft(
					$.props.findingsSearch,
					$.model.searchDraft,
				)
				const url = findingsUrl(bucket === null ? rest : { ...rest, severity: bucket })
				return bucket === null
					? $.run(go(url))
					: $.evolve({ collapsed: without($.model.collapsed, bucket) }).run(go(url))
			},
			ToggledSection: ($, { bucket }) =>
				$.evolve({
					collapsed: Arr.contains($.model.collapsed, bucket)
						? without($.model.collapsed, bucket)
						: [...$.model.collapsed, bucket],
				}),
			ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		},
		subscriptions: ($) => {
			const data = dataOf($.props, $.queries, $.model.nowMs)
			const live = Arr.map(runningRuns(data), (run) => run.id)
			return [
				reportBreadcrumbs(breadcrumbsOf("code", $.props.tab)),
				reportRails(SECURITY_RAIL),
				!isClockFixed &&
					Subscription.make("clock", true, () =>
						pollTicks(CLOCK).pipe(
							Stream.mapEffect(() =>
								Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
							),
						),
					),
				live.length > 0 &&
					Subscription.make("poll", true, () =>
						pollTicks(POLL).pipe(Stream.map(() => Msg.TickedPoll())),
					),
				Subscription.make("liveRuns", Arr.join(live, ","), () =>
					Stream.make(Msg.SawLiveRuns({ runIds: live })),
				),
				Subscription.make("routeQuery", $.props.findingsSearch.q ?? "", (q) =>
					Stream.make(Msg.ChangedRouteQuery({ q })),
				),
				Subscription.make("routeRejected", $.props.findingsSearch.rejected === true, (rejected) =>
					Stream.make(Msg.ChangedRouteRejected({ rejected })),
				),
			]
		},
		view: (h, model) => {
			const props = h.props
			const data = dataOf(props, h.queries, model.nowMs)
			const view: TabsView = {
				data,
				model,
				grants: grantsOf(props, h.queries),
				timeZone: props.context.timeZone,
			}
			const frame = {
				...securityRailFlags(props.context),
				source: "code",
				codeTab: props.tab,
				rails: railSheetsOf(props, Msg.ClosedRailSheet()),
			} as const
			const gate = props.context.hasSecurityAudit ? pageGateOf(data) : "disabled"
			if (gate !== null) return SecurityLayout(h, frame, [GateState(h, gate)])
			const settings = settingsOf(data)
			const overlay = [
				AddTargetDialog(h, {
					// Mounted afresh per open, and once the org's settings arrive, so it starts from their models.
					key: `security-add-target-${model.dialogGeneration}-${settings === null ? "unread" : "read"}`,
					props: {
						open: model.isAddTargetOpen,
						repositories: activeRepositoriesOf(data),
						orgSettings: settings,
					},
					onEmit: {
						Closed: () => Msg.ClosedAddTarget(),
						Added: ({ target, run }) => Msg.AddedTarget({ target, run }),
						AddedWithoutRun: ({ target, failure }) =>
							Msg.AddedTargetWithoutRun({ target, failure }),
					},
				}),
				...(settings === null
					? []
					: [
							SpendSettingsDialog(h, {
								key: `security-spend-settings-${model.dialogGeneration}`,
								props: { open: model.isSpendOpen, settings },
								onEmit: {
									Closed: () => Msg.ClosedSpend(),
									Saved: ({ settings: saved }) => Msg.SavedSpend({ settings: saved }),
								},
							}),
						]),
			]
			const aiCardGate = props.context.aiCardGate
			const page = { ...frame, aiCardGate, overlay }
			switch (props.tab) {
				case "overview":
					return SecurityLayout(
						h,
						{ ...page, actions: OverviewActions(h, view) },
						OverviewBody(h, view),
					)
				case "findings":
					return SecurityLayout(
						h,
						{ ...page, actions: AddTargetButton(h, view) },
						FindingsBody(h, view),
					)
				case "runs":
					return SecurityLayout(
						h,
						{ ...page, actions: StartRunAction(h, view, aiCardGate) ?? AddTargetButton(h, view) },
						RunsBody(h, view),
					)
			}
		},
	})
}

export const TabsPageNoDeps = makeTabsPage()

/** The page with its queries and writes. */
export const TabsPage = TabsPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		ListSecurityTargets.layer,
		ListSecurityRuns.layer,
		GetSecuritySettings.layer,
		GithubStatus.layer,
		ListAllSecurityFindings.layer,
		ListAllSecurityTargetRuns.layer,
		GetSecurityLatestRuns.layer,
		RetryTabs.layer,
		PollRuns.layer,
		RefreshFinished.layer,
		StartSecurityRun.layer,
		CreateSecurityTarget.layer,
		StartFirstRun.layer,
		SaveSecuritySettings.layer,
		...appRequestsLayer,
	]),
)
