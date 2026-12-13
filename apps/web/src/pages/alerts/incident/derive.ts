// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The incident page's derivations: the incident and its rule from the live rows, and what it sends. */
import { floor } from "@maple/math"
import {
	AlertFlowId,
	AlertFlowRunId,
	type AlertIncidentDocument,
	AlertRulePreviewResponse,
	type AlertRuleDocument,
	type AlertRuleId,
	IsoDateTimeString,
	isManagedSignalType,
} from "@maple/domain/http"
import type {
	V2AlertIncident,
	V2AlertRulePreviewParams,
	V2AnomalyIncident,
	V2InvestigationCreateParams,
} from "@maple/domain/http/v2"
import { isSloBudgetIncident } from "@maple/domain/slo"
import { formatWarehouseDateTime } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatSignalValue, ruleToFormState, signalLabels } from "@maple/web-data/alerts/form-utils"
import { budgetUsedLabel, incidentGroup } from "@maple/web-data/alerts/incident-timeline"
import {
	formatSignalValue as formatAnomalyValue,
	SIGNAL_LABEL as ANOMALY_SIGNAL_LABEL,
} from "@maple/web-data/anomalies/format"
import {
	type AlertIncidentRow,
	type AlertRuleRow,
	type AlertRuleStateRow,
	buildRuleStatesByRuleId,
	rowsToAlertIncidentDocuments,
	rowToAlertIncidentDocument,
	rowToAlertRuleDocument,
} from "@maple/web-data/collections/alerts"
import { Number as Num, DateTime, Array as Arr, Option, Schema } from "effect"
import { withAcknowledgement, withResolution } from "../model/shared/commands"
import { previewPayload } from "../model/shared/preview"
import { matchersForRule } from "../model/shared/silences"
import type { Scope } from "../silence-dialog/form"

const MINUTE_MS = 60_000

/** The minute the incident was last seen. */
export const minuteOf = (nowMs: number): number =>
	Num.multiply(floor(Num.divideUnsafe(nowMs, MINUTE_MS)), MINUTE_MS)

/** The alert flow whose run opened the incident, and that run when known. */
export interface IncidentFlow {
	readonly id: AlertFlowId
	readonly runId: AlertFlowRunId | null
}

export interface IncidentView {
	readonly incident: AlertIncidentDocument
	readonly rule: AlertRuleDocument | null
	/** The alert flow that opened it; `null` for a rule's own incident. */
	readonly flow: IncidentFlow | null
	readonly ruleIncidents: ReadonlyArray<AlertIncidentDocument>
	readonly range: Readonly<{ start: number; end: number }>
	readonly payload: Option.Option<V2AlertRulePreviewParams>
	/** The rule's recorded checks over `range`; `None` without a rule or for a monitor or SLO incident. */
	readonly checksQuery: Option.Option<
		Readonly<{ ruleId: AlertRuleId; since: IsoDateTimeString; until: IsoDateTimeString }>
	>
}

export type ViewKey = Readonly<{
	incidentId: string
	/** `null` while the live rows have not arrived. */
	incidents: ReadonlyArray<AlertIncidentRow> | null
	rules: ReadonlyArray<AlertRuleRow> | null
	states: ReadonlyArray<AlertRuleStateRow> | null
	nowMs: number | null
}>

/** The state rows of one rule (one per group). */
export const ruleStatesOf = (states: ReadonlyArray<AlertRuleStateRow> | null, ruleId: string) =>
	Arr.filter(states ?? [], (row) => row.rule_id === ruleId)

/** A write's answer laid over the synced row until that row moves on. */
export type RowPatch = Readonly<{
	incident: V2AlertIncident
	kind: "acknowledged" | "resolved"
	rowUpdatedAt: string
}>

/** The rows with `patch` over the incident's row while that row is the one the write saw. */
export const patchedRows = (
	rows: ReadonlyArray<AlertIncidentRow> | null,
	incidentId: string,
	patch: RowPatch | null,
): ReadonlyArray<AlertIncidentRow> | null => {
	if (rows === null || patch === null) return rows
	const isCurrent = Arr.some(rows, (row) => row.id === incidentId && row.updated_at === patch.rowUpdatedAt)
	if (!isCurrent) return rows
	return patch.kind === "acknowledged"
		? withAcknowledgement(rows, patch.incident)
		: withResolution(rows, patch.incident)
}

const decodeFlowId = Schema.decodeUnknownOption(AlertFlowId)
const decodeRunId = Schema.decodeUnknownOption(AlertFlowRunId)

const incidentFlowOf = (row: AlertIncidentRow): IncidentFlow | null =>
	Option.getOrNull(
		Option.map(decodeFlowId(row.flow_id), (id) => ({
			id,
			runId: Option.getOrNull(decodeRunId(row.flow_run_id)),
		})),
	)

const incidentView = (
	key: ViewKey,
	incidentRow: AlertIncidentRow,
	incident: AlertIncidentDocument,
	now: number,
): IncidentView => {
	const rule = Option.match(
		Arr.findFirst(key.rules ?? [], (row) => row.id === incidentRow.rule_id),
		{
			onNone: () => null,
			onSome: (ruleRow) =>
				Option.getOrNull(
					rowToAlertRuleDocument(
						ruleRow,
						buildRuleStatesByRuleId(ruleStatesOf(key.states, incidentRow.rule_id)),
					),
				),
		},
	)
	const start = toEpochMs(incident.firstTriggeredAt)
	const pad = Num.multiply(Num.ReducerMax.combine(30, Num.multiply(rule?.windowMinutes ?? 5, 4)), MINUTE_MS)
	const end =
		incident.resolvedAt != null
			? Num.ReducerMin.combine(Num.sum(toEpochMs(incident.resolvedAt), pad), now)
			: now
	const range = {
		start: Num.subtract(start, pad),
		end: Num.ReducerMax.combine(end, Num.sum(start, MINUTE_MS)),
	}
	// A monitor's or SLO's rule has no query to replay, and an anomaly rule records only severity codes.
	const replayable =
		rule === null || isManagedSignalType(incident.signalType) || incident.signalType === "anomaly"
			? null
			: rule
	return {
		incident,
		rule,
		flow: incidentFlowOf(incidentRow),
		ruleIncidents: rowsToAlertIncidentDocuments(
			Arr.filter(key.incidents ?? [], (row) => row.rule_id === incidentRow.rule_id),
		),
		range,
		checksQuery:
			replayable === null
				? Option.none()
				: Option.some({
						ruleId: replayable.id,
						since: IsoDateTimeString.make(DateTime.formatIso(DateTime.makeUnsafe(range.start))),
						until: IsoDateTimeString.make(DateTime.formatIso(DateTime.makeUnsafe(range.end))),
					}),
		payload:
			replayable === null
				? Option.none()
				: previewPayload(ruleToFormState(replayable), {
						startTime: formatWarehouseDateTime(range.start),
						endTime: formatWarehouseDateTime(range.end),
					}),
	}
}

/** The incident and its rule, or `None` while the rows have not answered or lack it. */
export const incidentViewOf = (key: ViewKey): Option.Option<IncidentView> => {
	if (key.incidents === null || key.nowMs === null) return Option.none()
	const now = key.nowMs
	// Only this incident's rule is decoded: the org's other rules and incidents are never shown here.
	// An incident this build cannot read renders as not found rather than crashing the page.
	return Option.flatMap(
		Arr.findFirst(key.incidents, (row) => row.id === key.incidentId),
		(row) =>
			Option.map(rowToAlertIncidentDocument(row), (incident) => incidentView(key, row, incident, now)),
	)
}

/** A grouped rule previews every group; the incident is about one of them. */
export const groupPreviewOf = (
	preview: AlertRulePreviewResponse | null,
	incident: AlertIncidentDocument,
): AlertRulePreviewResponse | null => {
	if (preview == null || incident.groupKey == null) return preview
	const series = Arr.filter(preview.series, (s) => s.groupKey === incident.groupKey)
	if (series.length === 0 || series.length === preview.series.length) return preview
	return new AlertRulePreviewResponse({ ...preview, series, wouldFire: [] })
}

export type FixedScope = Extract<Scope, { readonly _tag: "Fixed" }>

/** What Silence covers: the incident's rule, or only its group when the rule is grouped by service. */
export const silenceScopeOf = (view: IncidentView): FixedScope => {
	const { incident, rule } = view
	const group = incidentGroup(incident)
	const name = rule?.name ?? incident.ruleName
	const label = group === null ? name : `${name} · ${group}`
	const service = incident.labels?.service
	const environment = incident.labels?.environment
	// An anomaly's group is its service and environment: silence those, not the whole rule.
	if (incident.signalType === "anomaly" && service !== undefined)
		return {
			_tag: "Fixed",
			label,
			matchers:
				environment === undefined
					? { rule_ids: [incident.ruleId], services: [service] }
					: { rule_ids: [incident.ruleId], services: [service], environments: [environment] },
		}
	return rule === null
		? { _tag: "Fixed", label: name, matchers: { rule_ids: [incident.ruleId] } }
		: { _tag: "Fixed", label, matchers: matchersForRule(rule, group) }
}

const budgetFacts = (incident: AlertIncidentDocument) => [
	{ label: "Signal", value: "SLO error budget" },
	{ label: "Observed", value: budgetUsedLabel(incident.lastObservedValue) },
]

const thresholdFacts = (incident: AlertIncidentDocument) => [
	{ label: "Signal", value: signalLabels[incident.signalType] },
	{ label: "Observed", value: formatSignalValue(incident.signalType, incident.lastObservedValue) },
	{ label: "Threshold", value: formatSignalValue(incident.signalType, incident.threshold) },
]

/** An anomaly's facts are the detector's readings; with none loaded (or a stale one), none are sent. */
const anomalyFacts = (anomaly: V2AnomalyIncident | null) =>
	anomaly === null
		? []
		: [
				{ label: "Signal", value: ANOMALY_SIGNAL_LABEL[anomaly.signal_type] },
				{
					label: "Observed",
					value: formatAnomalyValue(anomaly.signal_type, anomaly.last_observed_value),
				},
				{
					label: "Baseline",
					value: formatAnomalyValue(anomaly.signal_type, anomaly.baseline_median),
				},
			]

/** The investigation to start for the incident, with its facts. */
export const investigationPayload = (
	incident: AlertIncidentDocument,
	anomaly: V2AnomalyIncident | null,
): V2InvestigationCreateParams => ({
	subject:
		incident.errorIssueId != null
			? {
					type: "incident",
					incident_kind: "alert",
					incident_id: incident.id,
					issue_id: incident.errorIssueId,
				}
			: { type: "incident", incident_kind: "alert", incident_id: incident.id },
	snapshot: {
		title: incident.ruleName,
		scope: incidentGroup(incident) ?? "all",
		status: incident.status,
		severity: incident.severity === "critical" ? "critical" : "medium",
		facts:
			incident.signalType === "anomaly"
				? anomalyFacts(anomaly)
				: isSloBudgetIncident(incident)
					? budgetFacts(incident)
					: thresholdFacts(incident),
		references: incident.errorIssueId
			? [{ label: "Issue", url: `/errors/issues/${incident.errorIssueId}` }]
			: [],
		incidentStartedAt: incident.firstTriggeredAt,
		incidentEndedAt: incident.resolvedAt,
	},
})
