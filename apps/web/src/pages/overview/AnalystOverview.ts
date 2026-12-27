/** `/` for an analyst: is the product working, and what is worth knowing. */
import { pingTrigger } from "../../kit/UptimeParts"
import { RelativeTime } from "../../kit/RelativeTime"
import type { AlertIncidentDocument } from "@maple/domain/http"
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { presenceOf } from "@maple/views/data/signal-presence"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { PageDescription, PageTitle } from "@maple/views/kit/PageLayout"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { Strip } from "@maple/views/kit/Rule"
import { Skeleton, SkeletonLine, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { formatAlertDuration } from "@maple/web-data/alerts/form-utils"
import { incidentSubline, incidentTitle } from "@maple/web-data/alerts/overview-derive"
import { Number as Num, Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { resolveWindow } from "../../data/time-range"
import { sloHref, slosTabHref } from "../alerts/model/shared/slo-commands"
import { scopeLine } from "../alerts/model/shared/slo-derive"
import { alertsHref, incidentHref } from "../../kit/alert-links"
import { msIso } from "../../kit/alert-time"
import { monitorHref, uptimeTabHref } from "../../kit/uptime/commands"
import { targetLine, type UptimeMonitor } from "../../kit/uptime/derive"
import { AppRoute, hrefOf } from "../../route"
import { onIslandEvents } from "../../chrome"
import {
	AlertSeverityBadge,
	BudgetBar,
	IssueSeverityIcon,
	UptimeStatusChip,
	UptimeStatusSquare,
} from "../../kit/AlertMarks"
import { DashboardPage } from "../../kit/DashboardPage"
import {
	AnalystHomeTag,
	AnalystReadTags,
	ListAnalystMonitors,
	ListAnalystSlos,
	ListTopErrors,
	ReadAnalystClock,
} from "../../queries/analyst-home"
import { AlertIncidentRows, AlertRuleRows, ReadOverviewPresence } from "../../queries/overview"
import {
	type AnalystData,
	incidentsOf,
	SECTION_ROWS,
	type SloTrouble,
	slosOf,
	type TopError,
	uptimeOf,
	type Verdict,
	verdictOf,
} from "./analyst-data"
import { asData } from "./derive"
import { OverviewProps } from "./OperatorOverview"

/** The window the top errors are counted over. */
const ERRORS_WINDOW = "24h"
/** How long the verdict waits on the live incidents before saying they could not be checked. */
const INCIDENTS_LOAD_TIMEOUT_MS = 10_000
/** How long the rule count waits on its live rows. */
const RULES_LOAD_TIMEOUT_MS = 3_000

const RetryTarget = Schema.Literals(["Monitors", "Slos", "Errors"])
type RetryTarget = typeof RetryTarget.Type

export const AnalystMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: { target: RetryTarget },
	/** Back to a parked page: every read is asked again against the clock. */
	Revived: {},
})
export type AnalystMessage = typeof AnalystMessage.Type

export const CompleteAnalystReloadSpin = Command.make(
	"analyst-home/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), AnalystMessage.CompletedReloadSpin({ version })),
)

/** Reload and a return to the page: every analyst read asks again. */
export class RefreshAnalystHome extends Command.Service<RefreshAnalystHome>()("analyst-home/Refresh", {
	invalidates: () => [AnalystHomeTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A section's Try again: only its own read asks again. */
export class RetryAnalystRead extends Command.Service<RetryAnalystRead>()("analyst-home/Retry", {
	args: { target: RetryTarget },
	invalidates: ({ target }) => [AnalystReadTags[target]],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const AnalystDef = Html.component({
	name: "AnalystHomePage",
	props: OverviewProps,
	model: Schema.Struct({
		/** Grows on each return to a parked page: the clock is read again. */
		visit: Schema.Number,
		/** Reloads so far (non-zero stops snapping) and the 600 ms spinner. */
		refreshVersion: Schema.Number,
		isReloading: Schema.Boolean,
	}),
	message: AnalystMessage,
	queries: {
		clock: {
			query: ReadAnalystClock,
			args: ({ props, model }) => ({
				orgId: props.context.orgId,
				visit: model.visit,
				refreshVersion: model.refreshVersion,
			}),
		},
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: INCIDENTS_LOAD_TIMEOUT_MS }),
		},
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: RULES_LOAD_TIMEOUT_MS }),
		},
		monitors: { query: ListAnalystMonitors, args: ({ props }) => ({ orgId: props.context.orgId }) },
		slos: { query: ListAnalystSlos, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The last 24 hours, snapped to the cache grid until a Reload.
		errors: {
			query: ListTopErrors,
			args: ({ props, model, queries }) => {
				if (!AsyncResult.isSuccess(queries.clock)) return undefined
				const window = resolveWindow(
					{
						preset: ERRORS_WINDOW,
						snap: model.refreshVersion === 0,
						timeZone: props.context.timeZone,
					},
					queries.clock.value,
				)
				return { orgId: props.context.orgId, ...window }
			},
		},
		presence: { query: ReadOverviewPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Queries = Parameters<Parameters<typeof AnalystDef.view>[0]>[0]["queries"]

/** A live read as the Foldkit page held it: `Failure` once the sync failed or stalled. */
const liveData = <A, B>(
	result: AsyncResult.AsyncResult<
		Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: "Unavailable" }>
	>,
	read: (rows: ReadonlyArray<A>) => B,
): AsyncData.AsyncData<B, "Unavailable"> => {
	const live = AsyncResult.isSuccess(result) ? result.value : null
	if (live === null) return AsyncData.Loading()
	return live._tag === "Unavailable"
		? AsyncData.Failure({ error: "Unavailable" })
		: AsyncData.Success({ data: read(live.rows) })
}

const dataOf = (queries: Queries): AnalystData => ({
	incidents: liveData(queries.incidents, (rows) => rows),
	ruleCount: liveData(queries.rules, (rows) => rows.length),
	monitors: asData(queries.monitors),
	slos: asData(queries.slos),
	errors: asData(queries.errors),
	presence: asData(queries.presence),
})

type H = Html.H<AnalystMessage>

/** What an analyst cannot do themselves, said once per empty section. */
const ASK_AN_ENGINEER = "An engineer on your team can set them up."

const SKELETON_WIDTHS = ["48", "40", "44"] as const

/** The status line: the verdict as the page's `<h1>`, then the counts that back it. */
const StatusLine = (h: H, verdict: Verdict) =>
	verdict._tag === "Loading"
		? VStack(h, { gap: "2.5" })
				.attrs({ "aria-busy": "true", "aria-label": "Checking the status" })
				.children(
					Skeleton(h, { className: "h-7 w-64 max-w-full" }),
					Skeleton(h, { className: "h-3.5 w-96 max-w-full" }),
				)
		: VStack(h, { gap: "1" }).children(
				HStack(h, { gap: "2.5", align: "start" }).children(
					StatusDot(h, { tone: verdict.tone, size: "lg", className: "mt-3" }),
					PageTitle(h, { wrap: true }).children(verdict.sentence),
				),
				verdict.support.length === 0
					? null
					: PageDescription(h, "pl-4.5 text-sm").children(Arr.join(verdict.support, " · ")),
			)

type SectionOptions = Readonly<{
	title: string
	/** The header's right side: the count that sums the section up, undefined until it is ready. */
	summary?: string | undefined
	footer: Readonly<{ label: string; href: string }>
}>

/** One panel per question: a quiet title and count, its rows or one line, then the way to the full page. */
const Section = (h: H, options: SectionOptions, body: ReadonlyArray<View.Content<AnalystMessage>>) =>
	Panel(h, {}).children(
		PanelHeader(h, {
			title: options.title,
			action:
				options.summary === undefined
					? null
					: Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(options.summary),
		}),
		// Grows, so two panels side by side keep their footers on one line.
		VStack(h, { grow: true }).children(body),
		Strip(h, { kind: "foot" }).children(
			Typography(h, { size: "xs", as: "div" }).children(
				TextLink(h, { href: options.footer.href, tone: "muted" }).children(
					options.footer.label,
					Icon(h, "ArrowRightIcon", { size: 12 }),
				),
			),
		),
	)

/** A section's single line: nothing to list, or nothing set up. */
const Note = (h: H, text: string) =>
	Strip(h, { kind: "row" }).children(Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text))

const LoadingRows = (h: H, label: string) =>
	SkeletonList(h, {
		rows: 3,
		gap: "0",
		label,
		renderRow: (index) =>
			Strip(h, { kind: "row" })
				.key(String(index))
				.children(
					VStack(h, { gap: "2", className: "py-1" }).children(
						SkeletonLine(h, { width: SKELETON_WIDTHS[Num.remainder(index, 3)] ?? "44" }),
						SkeletonLine(h, { width: "28" }),
					),
				),
	})

/** A read that failed says so in its own section, with a way to ask again. */
const Failed = (h: H, title: string, failure: LoadFailure, target: RetryTarget) =>
	ErrorState(h, {
		failure,
		title,
		variant: "inline",
		onRetry: AnalystMessage.ClickedRetry({ target }),
		className: "px-4",
	})

const rowsOr = <A>(
	rows: ReadonlyArray<A>,
	toRow: (row: A) => View.Content<AnalystMessage>,
	whenEmpty: () => View.Content<AnalystMessage>,
): ReadonlyArray<View.Content<AnalystMessage>> =>
	rows.length === 0 ? [whenEmpty()] : Arr.map(Arr.take(rows, SECTION_ROWS), toRow)

/** "5 of 8 shown" once a section lists fewer rows than it has. */
const shownOf = (count: number): string | undefined =>
	count > SECTION_ROWS ? `${SECTION_ROWS} of ${count} shown` : undefined

const TrailingText = (h: H, text: string, className?: string) =>
	Typography(h, {
		size: "xs",
		tone: "muted",
		numeric: true,
		className: cn("whitespace-nowrap", className),
	}).children(text)

const IncidentRow = (h: H, incident: AlertIncidentDocument, nowMs: number) => {
	const openFor = `Open ${formatAlertDuration(incident.firstTriggeredAt, msIso(nowMs))}`
	return ListRow(h, {
		href: incidentHref(incident.id),
		divided: true,
		leading: AlertSeverityBadge(h, incident.severity, "w-18 justify-center"),
		title:
			incident.holdReason === null ? incidentTitle(incident) : `${incident.ruleName}: waiting on data`,
		// A narrow page has no room for the trailing lane: the duration leads the second line instead.
		meta: h.span.children(
			h.span.class("@md/page:hidden").children(`${openFor} · `),
			incidentSubline(incident),
		),
		trailing: TrailingText(h, openFor, "hidden @md/page:inline"),
	})
}

const IncidentsSection = (h: H, data: AnalystData, nowMs: number | null) => {
	const part = incidentsOf(data)
	const body = (): ReadonlyArray<View.Content<AnalystMessage>> => {
		if (part._tag === "Failed") return [Note(h, "Couldn't check incidents")]
		if (part._tag === "Loading" || nowMs === null) return [LoadingRows(h, "Loading incidents")]
		const { open, isSetUp } = part.value
		return rowsOr(
			open,
			(incident) => IncidentRow(h, incident, nowMs),
			() => Note(h, isSetUp ? "No open incidents" : `No alert rules yet. ${ASK_AN_ENGINEER}`),
		)
	}
	return Section(
		h,
		{
			title: "Open incidents",
			summary: part._tag === "Ready" ? shownOf(part.value.open.length) : undefined,
			footer: { label: "All incidents", href: alertsHref({}) },
		},
		body(),
	)
}

const MonitorRow = (h: H, monitor: UptimeMonitor, nowMs: number, timeZone: string) =>
	ListRow(h, {
		href: monitorHref(monitor.id),
		divided: true,
		leading: UptimeStatusSquare(h, monitor),
		title: monitor.name,
		meta: h.span.attrs(pingTrigger(monitor, { nowMs, timeZone })).children(targetLine(monitor, nowMs)),
		trailing: UptimeStatusChip(h, monitor, nowMs),
	})

const allPassing = (total: number): string =>
	total === 0
		? "No monitors are running"
		: total === 1
			? "The 1 monitor is passing"
			: `All ${total} monitors are passing`

const UptimeSection = (h: H, data: AnalystData, nowMs: number | null, timeZone: string) => {
	const part = uptimeOf(data)
	const body = (): ReadonlyArray<View.Content<AnalystMessage>> => {
		if (part._tag === "Failed")
			return Option.match(AsyncData.getError(data.monitors), {
				onNone: () => [Note(h, "Couldn't check uptime")],
				onSome: (failure) => [Failed(h, "Couldn't load monitors", failure, "Monitors")],
			})
		if (part._tag === "Loading" || nowMs === null) return [LoadingRows(h, "Loading monitors")]
		const { failing, total, isSetUp } = part.value
		return rowsOr(
			failing,
			(monitor) => MonitorRow(h, monitor, nowMs, timeZone),
			() => Note(h, isSetUp ? allPassing(total) : `No monitors yet. ${ASK_AN_ENGINEER}`),
		)
	}
	return Section(
		h,
		{
			title: "Uptime",
			// With nothing failing the body's one line already gives the count.
			summary:
				part._tag === "Ready" && part.value.failing.length > 0
					? `${part.value.passing} of ${part.value.total} passing`
					: undefined,
			footer: { label: "All monitors", href: uptimeTabHref() },
		},
		body(),
	)
}

const SLO_STATE = {
	burning: "Burning",
	spent: "Out of budget",
	"no-data": "No traffic matches",
} as const satisfies Record<SloTrouble["state"], string>

/** An SLO that counts nothing is neutral: its row names the filter, with no bar to read as healthy. */
const SloRowView = (h: H, { slo, state, budgetRemaining }: SloTrouble) =>
	ListRow(h, {
		href: sloHref(slo.id),
		divided: true,
		leading: StatusDot(h, { tone: state === "no-data" ? "neutral" : "crit", size: "lg" }),
		title: slo.name,
		meta: `${SLO_STATE[state]} · ${scopeLine(slo)}`,
		trailing:
			budgetRemaining === null
				? Typography(h, { size: "xs", tone: "muted" }).children("No data")
				: BudgetBar(h, budgetRemaining),
	})

const SlosSection = (h: H, data: AnalystData) => {
	const part = slosOf(data)
	const body = (): ReadonlyArray<View.Content<AnalystMessage>> => {
		if (part._tag === "Failed")
			return Option.match(AsyncData.getError(data.slos), {
				// The list loaded but none of its figures did: nothing here can say how an SLO is doing.
				onNone: () => [Note(h, "Couldn't check the SLOs' current figures. Reload to try again.")],
				onSome: (failure) => [Failed(h, "Couldn't load SLOs", failure, "Slos")],
			})
		if (part._tag === "Loading") return [LoadingRows(h, "Loading SLOs")]
		const { troubled, total, isSetUp } = part.value
		return rowsOr(
			troubled,
			(trouble) => SloRowView(h, trouble),
			() =>
				Note(
					h,
					!isSetUp
						? `No SLOs yet. ${ASK_AN_ENGINEER}`
						: total === 1
							? "The 1 SLO is within budget"
							: `All ${total} SLOs are within budget`,
				),
		)
	}
	return Section(
		h,
		{
			title: "SLOs",
			summary:
				part._tag === "Ready" && part.value.troubled.length > 0
					? `${part.value.within} of ${part.value.total} within budget`
					: undefined,
			footer: { label: "All SLOs", href: slosTabHref() },
		},
		body(),
	)
}

const ErrorRow = (h: H, error: TopError, nowMs: number, timeZone: string) =>
	ListRow(h, {
		href: hrefOf(AppRoute.ErrorIssue({ issueId: error.id, search: { timePreset: "24h" } })),
		divided: true,
		leading: IssueSeverityIcon(h, error.severity, 16),
		title: error.title,
		meta: h.span.children(
			Arr.join([error.serviceName, ...(error.detail === "" ? [] : [error.detail]), ""], " · "),
			RelativeTime(h, { value: error.lastSeenAt, nowMs, timeZone, prefix: "last seen" }),
		),
		// The noun gives way on a narrow page, so the title keeps its room; a screen reader still gets it.
		trailing: Typography(h, {
			size: "xs",
			tone: "muted",
			numeric: true,
			className: "whitespace-nowrap",
		}).children(
			error.count.toLocaleString(),
			h.span.class("sr-only @md/page:not-sr-only").children(` ${pluralize(error.count, "event")}`),
		),
	})

/** An empty list only means a clean window when the app is known to be sending data. */
const errorsNote = (presence: ReturnType<typeof presenceOf>["status"]): string => {
	if (presence === "present") return "No open errors in the last 24 hours"
	return presence === "absent"
		? "No error data yet. An engineer on your team can connect your app."
		: "No open errors"
}

const ErrorsSection = (h: H, data: AnalystData, nowMs: number | null, timeZone: string) => {
	const errors = data.errors
	const body = (): ReadonlyArray<View.Content<AnalystMessage>> => {
		if (AsyncData.isFailure(errors)) return [Failed(h, "Couldn't load errors", errors.error, "Errors")]
		return Option.match(nowMs === null ? Option.none() : AsyncData.getData(errors), {
			onNone: () => [LoadingRows(h, "Loading errors")],
			onSome: (rows) =>
				rowsOr(
					rows,
					(error) => ErrorRow(h, error, nowMs ?? 0, timeZone),
					() => Note(h, errorsNote(presenceOf(data.presence, "traces").status)),
				),
		})
	}
	return Section(
		h,
		{
			title: "Top errors",
			summary: "Last 24 hours",
			footer: { label: "All errors", href: hrefOf(AppRoute.Errors({ search: {} })) },
		},
		body(),
	)
}

/** The quiet last row: what an analyst does next, build a dashboard or turn on the weekly digests. */
const NextSteps = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "div", className: "px-4" }).children(
		HStack(h, { gap: "5", wrap: true }).children(
			TextLink(h, { href: hrefOf(AppRoute.Dashboards({ search: {} })), tone: "muted" }).children(
				Icon(h, "GridSquareCirclePlusIcon", { size: 14 }),
				"Build a dashboard",
			),
			TextLink(h, {
				href: hrefOf(AppRoute.Account({ search: { tab: "email-preferences" } })),
				tone: "muted",
			}).children(Icon(h, "EnvelopeIcon", { size: 14 }), "Get a weekly summary by email"),
		),
	)

export const AnalystOverviewNoDeps = AnalystDef.make({
	init: () => ({ visit: 0, refreshVersion: 0, isReloading: false }),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAnalystHome.make({}))
				.run(CompleteAnalystReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($, { target }) => $.run(RetryAnalystRead.make({ target })),
		// The last answers stay on screen while every read is asked again.
		Revived: ($) =>
			$.evolve({ visit: Num.increment($.model.visit), refreshVersion: 0, isReloading: false }).run(
				RefreshAnalystHome.make({}),
			),
	},
	subscriptions: () => [onIslandEvents<AnalystMessage>({ revived: () => AnalystMessage.Revived() })],
	view: (h, model) => {
		const data = dataOf(h.queries)
		const nowMs = AsyncResult.isSuccess(h.queries.clock) ? h.queries.clock.value : null
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					titleContent: StatusLine(h, verdictOf(data)),
					actions: RefreshButton(h, {
						onRefresh: AnalystMessage.ClickedReload(),
						isPending: model.isReloading,
						isIconOnly: true,
						label: "Reload",
					}),
					gap: "md",
				},
				[
					IncidentsSection(h, data, nowMs),
					Grid(h, { lg: 2, gap: "4" }).children(
						UptimeSection(h, data, nowMs, h.props.context.timeZone),
						SlosSection(h, data),
					),
					ErrorsSection(h, data, nowMs, h.props.context.timeZone),
					NextSteps(h),
				],
			),
		)
	},
})

export const AnalystOverview = AnalystOverviewNoDeps.pipe(
	Component.provide([
		ReadAnalystClock.layer,
		AlertIncidentRows.layer,
		AlertRuleRows.layer,
		ListAnalystMonitors.layer,
		ListAnalystSlos.layer,
		ListTopErrors.layer,
		ReadOverviewPresence.layer,
		RefreshAnalystHome.layer,
		RetryAnalystRead.layer,
	]),
)
