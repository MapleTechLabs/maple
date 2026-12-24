/** The prompt an incident hands a coding agent: what alerted, since when, and the Maple tools to use. */
import { type AlertIncidentDocument, type AlertRuleDocument, isManagedSignalType } from "@maple/domain/http"
import { formatSignalValue, signalLabels } from "@maple/web-data/alerts/form-utils"
import { conditionPhrase, incidentGroup } from "@maple/web-data/alerts/incident-timeline"
import { incidentTitle, isQueryIncident } from "@maple/web-data/alerts/overview-derive"
import { Number as Num, Array as Arr, String as Str } from "effect"

/** Group keys come from telemetry: on one line, a key cannot pose as a step of the prompt. */
const oneLine = (text: string): string => Str.trim(Str.replace(/\s+/g, " ")(text))

/** Reads only: acknowledging and resolving stay with the person on call. */
export const incidentAgentPrompt = (
	incident: AlertIncidentDocument,
	rule: AlertRuleDocument | null,
): string => {
	const group = incidentGroup(incident)
	// Uptime, SLO, anomaly and AI incidents have no threshold a person set, and their titles say what happened.
	const hasThreshold = !isManagedSignalType(incident.signalType) && incident.signalType !== "anomaly"
	const measured = isQueryIncident(incident) ? "Value" : signalLabels[incident.signalType]
	const services = rule?.serviceNames ?? []
	const environments = rule?.environments ?? []
	const facts = [
		`**Alert:** ${oneLine(incidentTitle(incident))}`,
		`**Maple incident ID:** ${incident.id}`,
		...(hasThreshold
			? [
					`**Rule:** ${oneLine(incident.ruleName)} (${incident.ruleId})`,
					`**Condition:** ${measured} ${conditionPhrase(incident)}, last read ${formatSignalValue(incident.signalType, incident.lastObservedValue)}`,
				]
			: []),
		...(group === null ? [] : [`**Group:** ${oneLine(group)}`]),
		...(services.length === 0 ? [] : [`**Services:** ${Arr.join(services, ", ")}`]),
		...(environments.length === 0 ? [] : [`**Environments:** ${Arr.join(environments, ", ")}`]),
		`**Severity:** ${incident.severity}`,
		`**Started:** ${incident.firstTriggeredAt}`,
		incident.resolvedAt === null ? "**Status:** still open" : `**Resolved:** ${incident.resolvedAt}`,
	]
	const steps = [
		`Call \`get_incident_timeline\` (incident_id "${incident.id}") for what happened so far.`,
		// A deleted rule has no configuration or checks left to read.
		...(hasThreshold && rule !== null
			? [
					`Call \`get_alert_rule\` and \`list_alert_checks\` (rule_id "${incident.ruleId}") to see what the rule measures and how the value moved before it fired.`,
				]
			: []),
		"Check what changed just before it started with `service_deployments`, then use `search_traces`, `inspect_trace` and `search_logs` around that time to find the failing path.",
		"Locate the responsible code or configuration in this repository, then explain the root cause and what shows it.",
		"Propose the smallest change that stops the impact, and say how to confirm it worked.",
	]
	return Arr.join(
		[
			"I'm responding to an alert incident in Maple. You have the Maple MCP server connected. Use its tools to find the root cause.",
			"",
			...facts,
			"",
			"Please:",
			...Arr.map(steps, (step, index) => `${Num.increment(index)}. ${step}`),
			"",
			"Leave acknowledging and resolving the incident to me.",
		],
		"\n",
	)
}
