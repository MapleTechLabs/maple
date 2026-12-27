/** `/security/code/runs/$runId` (Effect UI): one audit run, live while it is in progress. */
import type { SecurityAuditEvent, SecurityAuditRunDetail, SecurityAuditTarget } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Array as Arr, Clock, Duration, Effect, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { gateOf, isLive, shortId } from "../kit/format"
import { AppRoute, hrefOf } from "../../../route"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { appRequestsLayer, Navigate, toast } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { NO_RAILS } from "../../../outbox"
import {
	GetSecurityRun,
	GetSecuritySettings,
	ListSecurityRunEvents,
	ListSecurityRunFindings,
	ListSecurityRunUnits,
	ListSecurityTargets,
} from "../../../queries/security-code"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { GateState } from "../kit/CodeParts"
import { Placeholder } from "../Parts"
import { SecurityStack } from "../SecurityLayout"
import { codeCrumbs } from "../sources"
import { isDetailsOpen, mergeEvents } from "./derive"
import {
	CancelSecurityRun,
	EVENTS_PAGE,
	FetchOlderEvents,
	ParseSecurityReports,
	ReadRunClock,
	RefreshRun,
	RunMessage as Msg,
	RunModel,
	StartAnotherRun,
} from "./messages"
import { CancelDialog, RunDetails } from "./view"
import { LiveProgress } from "./view-live"
import { FindingSheet, FindingsSection, ReportSheet } from "./view-findings"
import { RunActions, RunTitle, StopBanner } from "./view-header"

export const RunProps = nativePageProps({ runId: SecurityAuditRunId })
type RunProps = typeof RunProps.Type

const orgRun = (props: RunProps) => ({ orgId: props.context.orgId, runId: props.runId })

const RunDef = Html.component({
	name: "SecurityRunPage",
	props: RunProps,
	model: RunModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		run: { query: GetSecurityRun, args: ({ props }) => orgRun(props) },
		events: { query: ListSecurityRunEvents, args: ({ props }) => orgRun(props) },
		units: { query: ListSecurityRunUnits, args: ({ props }) => orgRun(props) },
		targets: { query: ListSecurityTargets, args: ({ props }) => ({ orgId: props.context.orgId }) },
		findings: { query: ListSecurityRunFindings, args: ({ props }) => orgRun(props) },
		settings: { query: GetSecuritySettings, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Queries = Parameters<Parameters<typeof RunDef.view>[0]>[0]["queries"]
type Impl = Parameters<typeof RunDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ClickedLoadOlder: unknown }>["ClickedLoadOlder"]>[0]

const NOT_FOUND = "security_audit_run_not_found"

/** The run as last read: a failed poll keeps it, unless the run is gone or its read is refused. */
const runOf = (queries: Pick<Queries, "run">): SecurityAuditRunDetail | null =>
	AsyncResult.matchWithError(queries.run, {
		onInitial: () => false,
		onSuccess: () => false,
		onError: (failure) => failure.code === NOT_FOUND || gateOf(failure) !== null,
		onDefect: () => false,
	})
		? null
		: Option.getOrNull(AsyncResult.value(queries.run))

const targetOf = (
	queries: Pick<Queries, "targets">,
	run: SecurityAuditRunDetail,
): SecurityAuditTarget | null =>
	AsyncResult.isSuccess(queries.targets)
		? Option.getOrNull(
				Arr.findFirst(queries.targets.value.targets, (target) => target.id === run.targetId),
			)
		: null

const grantsOf = (props: RunProps, queries: Pick<Queries, "grants">): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

export const breadcrumbsOf = (
	runId: SecurityAuditRunId,
	target: SecurityAuditTarget | null,
): ReadonlyArray<BreadcrumbEntry> => [
	...codeCrumbs(
		target === null
			? { label: "Runs", href: hrefOf(AppRoute.SecurityCodeRuns({ search: {} })) }
			: {
					label: target.repository,
					href: hrefOf(AppRoute.SecurityCodeRuns({ search: { target: target.id } })),
				},
	),
	{ label: `Run ${shortId(runId)}` },
]

/** Reads the page of events before `cursor`; one older read is in flight at a time. */
const fetchOlder = ($: Step, model: RunModel, cursor: SecurityAuditEvent) =>
	$.set({ ...model, isLoadingOlder: true, olderCursor: cursor }).run(
		FetchOlderEvents.make({ runId: $.props.runId, beforeAt: cursor.at, beforeId: cursor.id }).pipe(
			Command.match({
				onSuccess: ({ events }) => Msg.SucceededOlderEvents({ events }),
				onFailure: (failure) => Msg.FailedOlderEvents({ failure }),
			}),
		),
	)

/** The next gap that waited for the last older read, if any. */
const startQueuedGap = ($: Step, model: RunModel) => {
	const [head, ...rest] = model.queuedGaps
	return head === undefined
		? $.set(model)
		: fetchOlder($, { ...model, queuedGaps: rest, gapUntil: head.until }, head.cursor)
}

/** A live run, its events and its ledger are read again every 5 s; it stops once the run finishes. */
const POLL = Duration.seconds(5)

/** The page entered with `seed` over a fresh model, for tests and labs. */
export const makeRunPage = (seed: Partial<RunModel> = {}, isClockFixed = false) =>
	RunDef.make({
		init: ($) =>
			$.set({
				nowMs: 0,
				eventLog: [],
				isLoadingOlder: false,
				gapUntil: null,
				queuedGaps: [],
				olderCursor: null,
				hasMoreOlder: true,
				severity: null,
				collapsed: ["rejected"],
				openFingerprint: null,
				isFindingOpen: false,
				isDetailsOpen: null,
				unitFilter: "all",
				eventFilter: "all",
				isLedgerOpen: false,
				busy: null,
				isCancelOpen: false,
				isReportOpen: false,
				report: "report",
				parsedReports: [],
				wasLive: null,
				...seed,
			}).run(...(isClockFixed ? [] : [ReadRunClock.make({})])),
		update: {
			ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
			TickedPoll: ($, { nowMs }) => {
				const run = runOf($.queries)
				// New leads land while the run hunts; a finished run's list is final.
				return $.evolve({ nowMs }).run(RefreshRun.make({ findings: run !== null && isLive(run) }))
			},
			ReceivedEventsPage: ($, { events: page }) => {
				const model = $.model
				const newestHeld = model.eventLog[0]
				const merged: RunModel = { ...model, eventLog: mergeEvents(model.eventLog, page) }
				const oldest = page.at(-1)
				// A full page that never reached what we hold: more happened between polls than one page.
				const isGap =
					newestHeld !== undefined &&
					oldest !== undefined &&
					page.length >= EVENTS_PAGE &&
					!Arr.some(page, (event) => event.id === newestHeld.id) &&
					oldest.at >= newestHeld.at
				if (!isGap) return $.set(merged)
				const gap = { cursor: oldest, until: newestHeld }
				// One older read at a time: a gap found meanwhile waits for it to settle.
				return model.isLoadingOlder
					? $.set({ ...merged, queuedGaps: [...merged.queuedGaps, gap] })
					: fetchOlder($, { ...merged, gapUntil: gap.until }, gap.cursor)
			},
			SucceededOlderEvents: ($, { events }) => {
				const model = $.model
				const eventLog = mergeEvents(model.eventLog, events)
				const oldest = events.at(-1)
				// A page that adds nothing, or starts where it was asked to, cannot move the cursor.
				const isStuck =
					eventLog.length === model.eventLog.length || oldest?.id === model.olderCursor?.id
				const merged: RunModel = { ...model, eventLog, isLoadingOlder: false, olderCursor: null }
				const gap = model.gapUntil
				if (gap === null)
					return startQueuedGap($, {
						...merged,
						hasMoreOlder: events.length >= EVENTS_PAGE && !isStuck,
					})
				const isClosed =
					oldest === undefined ||
					isStuck ||
					events.length < EVENTS_PAGE ||
					Arr.some(events, (event) => event.id === gap.id) ||
					oldest.at < gap.at
				return isClosed
					? startQueuedGap($, { ...merged, gapUntil: null })
					: fetchOlder($, merged, oldest)
			},
			FailedOlderEvents: ($, { failure }) =>
				startQueuedGap($, {
					...$.model,
					isLoadingOlder: false,
					olderCursor: null,
					gapUntil: null,
				}).run(toast("error", "Couldn't load older events", failure.message)),
			// A run watched to the end keeps its details open and reads its results once more: the
			// last poll may have missed the final phase event and ledger.
			SawRunLive: ($, { isLive: live }) =>
				$.model.wasLive === true && !live
					? $.evolve({ wasLive: live, isDetailsOpen: $.model.isDetailsOpen ?? true }).run(
							RefreshRun.make({ findings: true }),
						)
					: $.evolve({ wasLive: live }),
			ClickedRetry: ($) => $.run(RefreshRun.make({ findings: true })),
			ClickedLoadOlder: ($) => {
				const oldest = $.model.eventLog.at(-1)
				return $.model.isLoadingOlder || oldest === undefined
					? $.model
					: fetchOlder($, $.model, oldest)
			},
			PickedSeverity: ($, { bucket }) =>
				$.evolve({
					severity: bucket,
					collapsed:
						bucket === null
							? $.model.collapsed
							: Arr.filter($.model.collapsed, (held) => held !== bucket),
				}),
			ToggledSection: ($, { bucket }) =>
				$.evolve({
					collapsed: Arr.contains($.model.collapsed, bucket)
						? Arr.filter($.model.collapsed, (held) => held !== bucket)
						: [...$.model.collapsed, bucket],
				}),
			ClickedFinding: ($, { fingerprint }) =>
				$.evolve({ openFingerprint: fingerprint, isFindingOpen: true }),
			ClosedFinding: ($) => $.evolve({ isFindingOpen: false }),
			ToggledDetails: ($) => $.evolve({ isDetailsOpen: !isDetailsOpen($.model, runOf($.queries)) }),
			PickedUnitFilter: ($, { filter }) => $.evolve({ unitFilter: filter }),
			PickedEventFilter: ($, { filter }) => $.evolve({ eventFilter: filter }),
			ToggledLedger: ($) => $.evolve({ isLedgerOpen: !$.model.isLedgerOpen }),
			ClickedStartRun: ($) => {
				const run = runOf($.queries)
				if (run === null || $.model.busy !== null) return $.model
				return $.evolve({ busy: "start" }).run(
					StartAnotherRun.make({ targetId: run.targetId }).pipe(
						Command.match({
							onSuccess: (started) => Msg.SucceededStartRun({ run: started }),
							onFailure: (failure) => Msg.FailedStartRun({ failure }),
						}),
					),
				)
			},
			SucceededStartRun: ($, { run }) =>
				$.evolve({ busy: null }).run(
					Navigate.make({ url: hrefOf(AppRoute.SecurityRun({ runId: run.id })), isReplace: false }),
				),
			FailedStartRun: ($, { failure }) =>
				$.evolve({ busy: null }).run(toast("error", failure.title, failure.message)),
			ClickedCancel: ($) => $.evolve({ isCancelOpen: true }),
			// A cancel in flight keeps its dialog: closing it would hide whether it went through.
			ClosedCancel: ($) => ($.model.busy === "cancel" ? $.model : $.evolve({ isCancelOpen: false })),
			ClickedConfirmCancel: ($) =>
				$.model.busy !== null
					? $.model
					: $.evolve({ busy: "cancel" }).run(
							CancelSecurityRun.make({ runId: $.props.runId }).pipe(
								Command.match({
									onSuccess: () => Msg.SucceededCancel(),
									onFailure: (failure) => Msg.FailedCancel({ failure }),
								}),
							),
						),
			SucceededCancel: ($) =>
				$.evolve({ busy: null, isCancelOpen: false }).run(toast("success", "Run cancelled")),
			FailedCancel: ($, { failure }) =>
				$.evolve({ busy: null, isCancelOpen: false }).run(
					toast(
						"error",
						failure.code === "security_audit_run_not_in_progress"
							? "The run had already finished"
							: failure.title,
						failure.message,
					),
				),
			ClickedReport: ($, { report }) => {
				const reports = runOf($.queries)?.reports ?? null
				const opened = $.evolve({ report, isReportOpen: true })
				return reports === null || $.model.parsedReports.length > 0
					? opened
					: opened.run(
							ParseSecurityReports.make({
								texts: [reports.report, reports.findingsDetail, reports.needsValidation],
							}),
						)
			},
			CompletedParseReports: ($, { parsed }) => $.evolve({ parsedReports: parsed }),
			ClosedReport: ($) => $.evolve({ isReportOpen: false }),
		},
		subscriptions: ($) => {
			const run = runOf($.queries)
			const live = run !== null && isLive(run)
			const page = AsyncResult.isSuccess($.queries.events) ? $.queries.events.value.events : null
			return [
				reportBreadcrumbs(
					breadcrumbsOf($.props.runId, run === null ? null : targetOf($.queries, run)),
				),
				reportRails(NO_RAILS),
				live &&
					Subscription.make("poll", true, () =>
						pollTicks(POLL).pipe(
							Stream.mapEffect(() =>
								Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedPoll({ nowMs })),
							),
						),
					),
				run !== null &&
					Subscription.make("runLive", live, (isRunLive) =>
						Stream.make(Msg.SawRunLive({ isLive: isRunLive })),
					),
				page !== null &&
					Subscription.make(
						"eventsPage",
						`${page[0]?.id ?? ""}:${page.at(-1)?.id ?? ""}:${page.length}`,
						() => Stream.make(Msg.ReceivedEventsPage({ events: page })),
					),
			]
		},
		view: (h, model) => {
			const props = h.props
			const queries = h.queries
			const failed = (failure: LoadFailure) => {
				const gate = gateOf(failure)
				return DashboardPage(h, {}, [
					gate !== null
						? GateState(h, gate)
						: failure.code === NOT_FOUND
							? ResourceNotFound(h, {
									title: "Run not found",
									description:
										"It may belong to another organization, or the link is stale.",
									back: {
										href: hrefOf(AppRoute.SecurityCodeRuns({ search: {} })),
										label: "Back to runs",
									},
								})
							: ErrorState(h, {
									failure,
									title: "Couldn't load the run",
									onRetry: Msg.ClickedRetry(),
								}),
				])
			}
			// A failed poll keeps the run on screen, and the next one still runs.
			const held = runOf(queries)
			const read =
				held === null ? queries.run : AsyncResult.success<SecurityAuditRunDetail, LoadFailure>(held)
			return AsyncResult.matchWithError(read, {
				onInitial: () =>
					DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
						Placeholder(h, "h-24 w-full"),
						Placeholder(h, "h-24 w-full"),
						Placeholder(h, "h-80 w-full"),
					]),
				onError: failed,
				onDefect: (defect) => failed(toLoadFailure(defect)),
				onSuccess: ({ value: run }) => {
					const viewer = {
						model,
						grants: grantsOf(props, queries),
						aiCardGate: props.context.aiCardGate,
					}
					const timeZone = props.context.timeZone
					const reads = { events: queries.events, units: queries.units, findings: queries.findings }
					const units = Option.getOrElse(
						Option.map(AsyncResult.value(queries.units), (read) => read.units),
						() => (AsyncResult.isFailure(queries.units) ? [] : null),
					)
					const settings = Option.getOrNull(AsyncResult.value(queries.settings))
					const open = AsyncResult.isSuccess(queries.findings)
						? Option.getOrNull(
								Arr.findFirst(
									queries.findings.value.findings,
									(finding) => finding.fingerprint === model.openFingerprint,
								),
							)
						: null
					return DashboardPage(
						h,
						{
							titleContent: RunTitle(h, run, targetOf(queries, run), model.nowMs, timeZone),
							actions: RunActions(h, viewer, run),
							scrollClassName: "pb-8",
						},
						[
							SecurityStack(h).children(
								...(isLive(run)
									? LiveProgress(h, run, units ?? [], settings, model.nowMs, timeZone)
									: StopBanner(h, viewer, run, units)),
								...FindingsSection(h, model, run, queries.findings),
								RunDetails(h, model, run, reads, timeZone),
							),
							CancelDialog(h, model),
							ReportSheet(h, model, run),
							FindingSheet(h, model, open),
						],
					)
				},
			})
		},
	})

export const RunPageNoDeps = makeRunPage()

/** The page with its queries and writes. */
export const RunPage = RunPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		GetSecurityRun.layer,
		GetSecuritySettings.layer,
		ListSecurityRunEvents.layer,
		ListSecurityRunUnits.layer,
		ListSecurityTargets.layer,
		ListSecurityRunFindings.layer,
		RefreshRun.layer,
		FetchOlderEvents.layer,
		StartAnotherRun.layer,
		CancelSecurityRun.layer,
		...appRequestsLayer,
	]),
)
