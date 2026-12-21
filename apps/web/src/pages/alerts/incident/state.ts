/** The incident page's state read off its props, Model and live rows, shared by its update and view. */
import type { AlertIncidentDocument } from "@maple/domain/http"
import type { V2AlertIncidentEvent } from "@maple/domain/http/v2"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { AlertIncidentRow, AlertRuleRow, AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RULE_CHART_TOKENS } from "../../../kit/RuleChart"
import { ANOMALY_CHART_TOKENS } from "../../../kit/AnomalyEvidence"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { ruleHref } from "../../../kit/alert-links"
import { flowHref } from "../model/flows/data"
import { smartAlertsHref } from "../model/smart/data"
import { type IncidentView, incidentViewOf, patchedRows, type RowPatch } from "./derive"

/** The rule chart's tokens and the anomaly chart's, which an anomaly rule's incident draws instead. */
export const INCIDENT_CHART_TOKENS: ReadonlyArray<string> = Arr.dedupe([
	...RULE_CHART_TOKENS,
	...ANOMALY_CHART_TOKENS,
])

/** How long the incidents' sync may take before the page says it is unavailable. */
export const INCIDENTS_LOAD_TIMEOUT_MS = 10_000
/** The rules wait as long: a page without its rule draws the incident alone until they come. */
export const RULES_LOAD_TIMEOUT_MS = 10_000

/** A version key from the values that move a read. */
const versionOf = (parts: ReadonlyArray<string | number | null | undefined>): string =>
	Arr.join(
		Arr.map(parts, (part) => (part == null ? "-" : String(part))),
		"|",
	)

type Live<A> = AsyncResult.AsyncResult<
	Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }> | Readonly<{ _tag: "Unavailable" }>,
	unknown
>

export type StateInputs = Readonly<{
	props: Readonly<{
		incidentId: string
		context: Readonly<{ hasAlertFlows: boolean; hasSmartAlerts?: boolean }>
	}>
	model: Readonly<{ nowMs: number | null; patch: RowPatch | null }>
	queries: Readonly<{
		incidents: Live<AlertIncidentRow>
		rules: Live<AlertRuleRow>
		states: AsyncResult.AsyncResult<ReadonlyArray<AlertRuleStateRow>, unknown>
	}>
}>

/** The rows once the sync delivered them; `null` while loading or after it stalled. */
const rowsOf = <A>(live: Live<A>): ReadonlyArray<A> | null =>
	AsyncResult.isSuccess(live) && live.value._tag === "Rows" ? live.value.rows : null

const isUnavailable = <A>(live: Live<A>): boolean =>
	AsyncResult.isFailure(live) || (AsyncResult.isSuccess(live) && live.value._tag === "Unavailable")

export type PageState = Readonly<{
	incidents: ReadonlyArray<AlertIncidentRow> | null
	rules: ReadonlyArray<AlertRuleRow> | null
	states: ReadonlyArray<AlertRuleStateRow> | null
	/** The incidents' sync stalled before it delivered any rows. */
	isUnavailable: boolean
	/** This incident's synced row. */
	row: Option.Option<AlertIncidentRow>
	view: Option.Option<IncidentView>
}>

export const stateOf = ($: StateInputs): PageState => {
	const incidents = patchedRows(rowsOf($.queries.incidents), $.props.incidentId, $.model.patch)
	const rules = rowsOf($.queries.rules)
	const states = AsyncResult.isSuccess($.queries.states) ? $.queries.states.value : null
	return {
		incidents,
		rules,
		states,
		isUnavailable: isUnavailable($.queries.incidents),
		row: Arr.findFirst(incidents ?? [], (row) => row.id === $.props.incidentId),
		view: incidentViewOf({
			incidentId: $.props.incidentId,
			incidents,
			rules,
			states,
			nowMs: $.model.nowMs,
		}),
	}
}

export const viewOf = ($: StateInputs): Option.Option<IncidentView> => stateOf($).view

/** This incident's synced row as a version: a change means the row moved. */
export const rowVersionOf = (live: Live<AlertIncidentRow>, incidentId: string): string | null =>
	Option.getOrNull(
		Option.map(
			Arr.findFirst(rowsOf(live) ?? [], (row) => row.id === incidentId),
			(row) =>
				versionOf([
					row.updated_at,
					row.status,
					row.severity,
					row.acknowledged_at,
					row.last_triggered_at,
				]),
		),
	)

/** What moves an escalation: a new page, an ack, a severity change, the resolve; and a due step. */
export const escalationVersion = (incident: AlertIncidentDocument, refresh: number): string =>
	versionOf([incident.status, incident.severity, incident.lastNotifiedAt, incident.acknowledgedAt, refresh])

/**
 * Keyed on the acknowledgement, so an ack from anywhere (Slack, the API) refetches the history, and
 * on what moves an escalation, so its pages to people land as they are sent.
 */
export const activityVersion = (incident: AlertIncidentDocument, refresh: number): string =>
	versionOf([
		incident.status,
		incident.severity,
		incident.lastNotifiedAt,
		// Epoch ms: the synced row and the API spell the same instant differently.
		incident.acknowledgedAt === null ? null : toEpochMs(incident.acknowledgedAt),
		refresh,
	])

/** The anomaly's evidence is read again whenever its alert incident moves (status, severity, a new breach). */
export const anomalyVersion = (incident: AlertIncidentDocument): string =>
	versionOf([incident.status, incident.severity, toEpochMs(incident.lastTriggeredAt)])

/** A page the escalation sent is still queued or sending. */
export const isPageInFlight = (
	activity: AsyncResult.AsyncResult<ReadonlyArray<V2AlertIncidentEvent>, LoadFailure>,
): boolean =>
	AsyncResult.isSuccess(activity) &&
	Arr.some(activity.value, (event) => event.page?.status === "queued" || event.page?.status === "sending")

export const breadcrumbsOf = ($: StateInputs): ReadonlyArray<BreadcrumbEntry> => {
	const state = stateOf($)
	return Option.match(state.view, {
		onNone: () => [
			{ label: "Alerts", href: "/alerts" },
			{
				label: state.isUnavailable
					? "Unavailable"
					: state.incidents === null || $.model.nowMs === null
						? "Loading…"
						: "Not found",
			},
		],
		onSome: ({ incident, rule, flow }) => [
			{ label: "Alerts", href: "/alerts" },
			incident.signalType === "smart_alert"
				? {
						label: "Maple AI Alerts",
						href:
							$.props.context.hasSmartAlerts === true
								? smartAlertsHref()
								: "/alerts?signal=smart_alert",
					}
				: // A flow's incident is named after the flow; once its rollout is withdrawn, the rule's.
					flow === null || !$.props.context.hasAlertFlows
					? { label: rule?.name ?? incident.ruleName, href: ruleHref(incident.ruleId) }
					: { label: incident.ruleName, href: flowHref(flow.id) },
			{ label: "Incident" },
		],
	})
}
