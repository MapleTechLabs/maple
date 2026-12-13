// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the rule page's actions send: an investigation's seed, a silence's scope, a rail bucket's span. */
import * as Num from "effect/Number"
import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { V2InvestigationCreateParams } from "@maple/domain/http/v2"
import { formatSignalValue, signalLabels } from "@maple/web-data/alerts/form-utils"
import { matchersForRule } from "../model/shared/silences"
import type { FixedScope } from "../incident/derive"

/** The rail's cells, as `RuleChartRail` draws them. */
export const RAIL_CELLS = 60

/** The incident's investigation, seeded with the rule. */
export const investigationPayload = (
	rule: AlertRuleDocument,
	incident: AlertIncidentDocument,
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
		title: rule.name,
		scope: incident.groupKey ?? "all",
		status: incident.status,
		severity: incident.severity === "critical" ? "critical" : "medium",
		facts: [
			{ label: "Signal", value: signalLabels[rule.signalType] },
			{ label: "Observed", value: formatSignalValue(rule.signalType, incident.lastObservedValue) },
			{ label: "Threshold", value: formatSignalValue(rule.signalType, incident.threshold) },
		],
		references: incident.errorIssueId
			? [{ label: "Issue", url: `/errors/issues/${incident.errorIssueId}` }]
			: [],
		incidentStartedAt: incident.firstTriggeredAt,
		incidentEndedAt: incident.resolvedAt,
	},
})

/** The header's Silence covers the whole rule. */
export const ruleSilenceScope = (rule: AlertRuleDocument): FixedScope => ({
	_tag: "Fixed",
	label: rule.name,
	matchers: matchersForRule(rule, null),
})

/** Bucket `index` of the rail's cells over `range`. */
export const bucketSpan = (index: number, range: Readonly<{ min: number; max: number }>) => {
	const width = Num.ReducerMax.combine(1, Num.subtract(range.max, range.min))
	return {
		index,
		start: Num.sum(range.min, Num.multiply(Num.divideUnsafe(index, RAIL_CELLS), width)),
		end: Num.sum(range.min, Num.multiply(Num.divideUnsafe(Num.increment(index), RAIL_CELLS), width)),
	}
}
