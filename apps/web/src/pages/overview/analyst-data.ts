// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AlertIncidentDocument, ErrorIssueDocument } from "@maple/domain/http"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { rowsToAlertIncidentDocuments } from "@maple/web-data/collections/alerts"
import type { ErrorByType } from "@maple/web-data/warehouse/errors"
import { Number as Num, Option, Order, Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { ErrorIssueId, IssueSeverity } from "@maple/domain/http"
import { V2Slo, V2SloStatus } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { Schema } from "effect"
import { budgetLeft, hasNoData, isBurning, isSpent } from "../alerts/model/shared/slo-derive"
import { sortIncidents } from "../alerts/model/shared/sort"
import { GENERIC_TYPES } from "../errors/hub-signal"
import { buildErrorSignals, type ErrorSignal } from "../errors/model/kit/error-signal"
import { displayStatus, type UptimeMonitor } from "../../kit/uptime/derive"

// The analyst's Overview: is the product working, and what is worth knowing.

/** An SLO beside its status (`listSloRows`); `status` is `null` when that read failed. */
export const SloRow = Schema.Struct({ slo: V2Slo, status: Schema.NullOr(V2SloStatus) })
export type SloRow = typeof SloRow.Type

/** One error issue with its events in the window. */
export const TopError = Schema.Struct({
	id: ErrorIssueId,
	title: Schema.String,
	serviceName: Schema.String,
	severity: Schema.NullOr(IssueSeverity),
	count: Schema.Number,
	lastSeenAt: Schema.String,
})
export type TopError = typeof TopError.Type

/** The page's reads, each slot as the Foldkit page held it. */
export type AnalystData = Readonly<{
	/** `Failure`: the live sync failed or stalled. */
	incidents: AsyncData.AsyncData<ReadonlyArray<AlertIncidentRow>, "Unavailable">
	/** How many alert rules the org has, to tell "nothing firing" from "nothing set up". */
	ruleCount: AsyncData.AsyncData<number, "Unavailable">
	monitors: AsyncData.AsyncData<ReadonlyArray<UptimeMonitor>, LoadFailure>
	slos: AsyncData.AsyncData<ReadonlyArray<SloRow>, LoadFailure>
	errors: AsyncData.AsyncData<ReadonlyArray<TopError>, LoadFailure>
	/** Whether the org ever sent traces, so "no errors" is not said of an app that reports nothing. */
	presence: AsyncData.AsyncData<SignalPresences, LoadFailure>
}>

/** Rows a section lists before its footer link takes over. */
export const SECTION_ROWS = 5
/** How many of the window's fingerprints are ranked to find the open issues among them. */
export const RANK_LIMIT = 25

/** One read as the page shows it: still out, failed, or answered. */
export type Part<A> =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed" }>
	| Readonly<{ _tag: "Ready"; value: A }>

const LOADING: Part<never> = { _tag: "Loading" }
const FAILED: Part<never> = { _tag: "Failed" }
const ready = <A>(value: A): Part<A> => ({ _tag: "Ready", value })

const partOf = <A, E, B>(data: AsyncData.AsyncData<A, E>, read: (value: A) => Part<B>): Part<B> =>
	Option.match(AsyncData.getData(data), {
		onNone: () => (AsyncData.isFailure(data) ? FAILED : LOADING),
		onSome: read,
	})

export type IncidentsSummary = Readonly<{
	/** Open incidents, critical first, then the latest trigger. */
	open: ReadonlyArray<AlertIncidentDocument>
	critical: number
	/** The org has alert rules (or had incidents); an unreadable rule count reads as set up. */
	isSetUp: boolean
}>

export const incidentsOf = (model: AnalystData): Part<IncidentsSummary> =>
	partOf(model.incidents, (rows) => {
		const open = sortIncidents(
			Arr.filter(rowsToAlertIncidentDocuments(rows), (incident) => incident.status === "open"),
		)
		const summary = (isSetUp: boolean): Part<IncidentsSummary> =>
			ready({
				open,
				critical: Arr.filter(open, (incident) => incident.severity === "critical").length,
				isSetUp,
			})
		if (rows.length > 0) return summary(true)
		// No incident ever: whether that is "all quiet" or "no rules" waits for the rule count.
		return Option.match(AsyncData.getData(model.ruleCount), {
			onNone: () => (AsyncData.isFailure(model.ruleCount) ? summary(true) : LOADING),
			onSome: (count) => summary(count > 0),
		})
	})

export type UptimeSummary = Readonly<{
	/** Checks that are running and have reported: paused and pending ones are left out. */
	total: number
	passing: number
	/** Down first, then the ones whose latest checks failed. */
	failing: ReadonlyArray<UptimeMonitor>
	isSetUp: boolean
}>

/** Checks exist but none is running and reporting. */
const isIdle = (uptime: UptimeSummary): boolean => uptime.isSetUp && uptime.total === 0

export const uptimeOf = (model: AnalystData): Part<UptimeSummary> =>
	partOf(model.monitors, (monitors) => {
		const withStatus = (status: ReturnType<typeof displayStatus>) =>
			Arr.filter(monitors, (monitor) => displayStatus(monitor) === status)
		const down = withStatus("down")
		const degraded = withStatus("degraded")
		const passing = withStatus("up").length
		return ready({
			total: Num.sum(Num.sum(passing, down.length), degraded.length),
			passing,
			failing: [...down, ...degraded],
			isSetUp: monitors.length > 0,
		})
	})

export type SloTrouble = Readonly<{
	slo: SloRow["slo"]
	/** `no-data`: its window counted no events, so nothing says whether it is within budget. */
	state: "burning" | "spent" | "no-data"
	/** The share of the error budget left, negative once overspent; `null` with no events to measure. */
	budgetRemaining: number | null
}>

export type SlosSummary = Readonly<{
	total: number
	within: number
	/** Burning first, then the ones out of budget, then the ones without data. */
	troubled: ReadonlyArray<SloTrouble>
	isSetUp: boolean
}>

export const slosOf = (model: AnalystData): Part<SlosSummary> =>
	partOf(model.slos, (rows) => {
		// Every status arrives in one read: none at all means that read failed, not that all is well.
		if (rows.length > 0 && Arr.every(rows, (row) => row.status === null)) return FAILED
		const incidents = Option.getOrElse(AsyncData.getData(model.incidents), () => [])
		const troubleOf = (row: SloRow): ReadonlyArray<SloTrouble> => {
			if (row.status === null) return []
			const budgetRemaining = budgetLeft(row.status)
			if (isBurning(row, incidents)) return [{ slo: row.slo, state: "burning", budgetRemaining }]
			if (isSpent(row.slo, row.status)) return [{ slo: row.slo, state: "spent", budgetRemaining }]
			return hasNoData(row.status) ? [{ slo: row.slo, state: "no-data", budgetRemaining }] : []
		}
		const troubled = Arr.flatMap(rows, troubleOf)
		const known = Arr.filter(rows, (row) => row.status !== null).length
		return ready({
			total: rows.length,
			within: Num.subtract(known, troubled.length),
			troubled: [
				...Arr.filter(troubled, (trouble) => trouble.state === "burning"),
				...Arr.filter(troubled, (trouble) => trouble.state === "spent"),
				...Arr.filter(troubled, (trouble) => trouble.state === "no-data"),
			],
			isSetUp: rows.length > 0,
		})
	})

export type Verdict =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{
			_tag: "Ready"
			tone: Tone
			sentence: string
			/** The counts that back the sentence, one per source. */
			support: ReadonlyArray<string>
	  }>

const incidentsLine = (part: Part<IncidentsSummary>): string => {
	if (part._tag !== "Ready") return "Couldn't check incidents"
	const { open, critical, isSetUp } = part.value
	if (!isSetUp) return "No alert rules"
	if (open.length === 0) return "No open incidents"
	const count = `${open.length} open ${pluralize(open.length, "incident")}`
	return critical === 0 ? count : `${count}, ${critical} critical`
}

const uptimeLine = (part: Part<UptimeSummary>): string => {
	if (part._tag !== "Ready") return "Couldn't check uptime"
	const { total, passing, isSetUp } = part.value
	if (!isSetUp) return "No uptime checks"
	if (total === 0) return "No uptime checks running"
	return `${passing} of ${total} uptime ${pluralize(total, "check")} passing`
}

const slosLine = (part: Part<SlosSummary>): string => {
	if (part._tag !== "Ready") return "Couldn't check SLOs"
	const { total, within, isSetUp, troubled } = part.value
	if (!isSetUp) return "No SLOs"
	const silent = Arr.filter(troubled, (trouble) => trouble.state === "no-data").length
	const line = `${within} of ${total} ${pluralize(total, "SLO")} within budget`
	return silent === 0 ? line : `${line}, ${silent} without data`
}

const listOf = (names: ReadonlyArray<string>): string =>
	Arr.matchRight(names, {
		onEmpty: () => "",
		onNonEmpty: (init, last) => (init.length === 0 ? last : `${Arr.join(init, ", ")} and ${last}`),
	})

/** What is wrong, in the order a reader should hear it: incidents, failing checks, SLOs. */
const problemsOf = (
	incidents: Part<IncidentsSummary>,
	uptime: Part<UptimeSummary>,
	slos: Part<SlosSummary>,
): ReadonlyArray<string> => {
	const open = incidents._tag === "Ready" ? incidents.value.open.length : 0
	const failing = uptime._tag === "Ready" ? uptime.value.failing.length : 0
	const troubled = slos._tag === "Ready" ? slos.value.troubled : []
	// An SLO without data is listed, not a problem: nothing says it is failing.
	const burning = Arr.filter(troubled, (trouble) => trouble.state === "burning").length
	const spent = Arr.filter(troubled, (trouble) => trouble.state === "spent").length
	return [
		...(open > 0 ? [`${countLabel(open, "incident")} open.`] : []),
		...(failing > 0 ? [`${countLabel(failing, "check")} failing.`] : []),
		...(burning > 0 ? [`${countLabel(burning, "SLO")} burning.`] : []),
		...(spent > 0 ? [`${countLabel(spent, "SLO")} out of budget.`] : []),
	]
}

/** The page's one-sentence answer; no verdict until incidents, uptime and SLOs have all answered. */
export const verdictOf = (model: AnalystData): Verdict => {
	const incidents = incidentsOf(model)
	const uptime = uptimeOf(model)
	const slos = slosOf(model)
	if (incidents._tag === "Loading" || uptime._tag === "Loading" || slos._tag === "Loading")
		return { _tag: "Loading" }
	const support = [incidentsLine(incidents), uptimeLine(uptime), slosLine(slos)]
	const problems = problemsOf(incidents, uptime, slos)
	if (problems.length > 0)
		return { _tag: "Ready", tone: "crit", sentence: Arr.join(problems, " "), support }
	const unchecked = [
		...(incidents._tag === "Failed" ? ["incidents"] : []),
		// Checks that are all paused or yet to report say nothing about whether the product is up.
		...(uptime._tag === "Failed" || (uptime._tag === "Ready" && isIdle(uptime.value)) ? ["uptime"] : []),
		...(slos._tag === "Failed" ? ["SLOs"] : []),
	]
	if (unchecked.length === 3)
		return { _tag: "Ready", tone: "neutral", sentence: "Couldn't check the status.", support: [] }
	if (unchecked.length > 0)
		return {
			_tag: "Ready",
			tone: "neutral",
			sentence: `No problems found, but ${listOf(unchecked)} couldn't be checked.`,
			support,
		}
	const isAnySetUp =
		(incidents._tag === "Ready" && incidents.value.isSetUp) ||
		(uptime._tag === "Ready" && uptime.value.isSetUp) ||
		(slos._tag === "Ready" && slos.value.isSetUp)
	return isAnySetUp
		? { _tag: "Ready", tone: "ok", sentence: "Everything is working.", support }
		: {
				_tag: "Ready",
				tone: "neutral",
				sentence: "Nothing is monitored yet.",
				support: ["An engineer on your team can set up alert rules, uptime checks and SLOs."],
			}
}

const firstLine = (text: string): string =>
	Str.trim(Option.getOrElse(Arr.head(Str.split("\n")(text)), () => ""))

/** The Errors list's title rule: a generic type gives way to its message, any other leads it. */
const titleOf = (signal: ErrorSignal): string => {
	const message = firstLine(signal.detail)
	if (message === "") return signal.title
	return GENERIC_TYPES.has(signal.title) ? message : `${signal.title}: ${message}`
}

const byWindowCount = Order.flip(
	Order.mapInput(Order.Number, (signal: ErrorSignal) => signal.windowCount ?? 0),
)

/** The issues with the most events in the window, joined to their counts the way the Errors list joins them. */
export const topErrorsOf = (
	issues: ReadonlyArray<ErrorIssueDocument>,
	warehouse: ReadonlyArray<ErrorByType>,
): ReadonlyArray<TopError> => {
	const signals = buildErrorSignals({ issues, warehouse, spark: [], investigations: new Map() })
	const counted = Arr.filter(signals, (signal) => (signal.windowCount ?? 0) > 0)
	return Arr.map(Arr.take(Arr.sort(counted, byWindowCount), SECTION_ROWS), (signal): TopError => ({
		id: signal.id,
		title: titleOf(signal),
		serviceName: signal.serviceName,
		severity: signal.severity,
		count: signal.windowCount ?? 0,
		lastSeenAt: signal.lastSeenAt,
	}))
}
