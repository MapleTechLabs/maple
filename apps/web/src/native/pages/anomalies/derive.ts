/** What the anomaly page derives from its incident: the not-found case, its crumb and its investigation. */
import type { AnomalyIncidentDocument } from "@maple/domain/http"
import type { V2InvestigationCreateParams } from "@maple/domain/http/v2"

import { SIGNAL_LABEL } from "@maple/web-data/anomalies/format"
import { Array as Arr } from "effect"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { alertsHref } from "../../../page/kit/alert-links"

const NOT_FOUND_TAG = "@maple/http/anomalies/AnomalyIncidentNotFoundError"

/** A typed 404 renders the not-found body, not the error. */
export const isNotFound = (failure: LoadFailure): boolean => failure._tag === NOT_FOUND_TAG

/**
 * The anomalies list is the Alerts Inbox's Anomalies view, which opens on open anomalies: a resolved
 * one, or one that could not be found, links to all of them so the list can include it.
 */
export const anomaliesHref = (status: AnomalyIncidentDocument["status"] | null): string =>
	alertsHref(status === "open" ? { signal: "anomaly" } : { signal: "anomaly", anomalyStatus: "all" })

export const crumbOf = (incident: AnomalyIncidentDocument): string =>
	Arr.join(
		Arr.filter(
			[incident.serviceName, SIGNAL_LABEL[incident.signalType], incident.deploymentEnv],
			Boolean,
		),
		" · ",
	)

export const investigationPayload = (incident: AnomalyIncidentDocument): V2InvestigationCreateParams => ({
	subject:
		incident.errorIssueId !== null
			? {
					type: "incident",
					incident_kind: "anomaly",
					incident_id: incident.id,
					issue_id: incident.errorIssueId,
				}
			: { type: "incident", incident_kind: "anomaly", incident_id: incident.id },
	snapshot: {
		title: `${SIGNAL_LABEL[incident.signalType]} · ${incident.serviceName}`,
		scope: incident.deploymentEnv || incident.serviceName,
		status: incident.status,
		severity: incident.severity === "critical" ? "critical" : "medium",
		facts: [
			{ label: "Signal", value: incident.signalType },
			{ label: "Service", value: incident.serviceName },
			{ label: "Last observed", value: String(incident.lastObservedValue) },
		],
		references: incident.errorIssueId
			? [{ label: "Issue", url: `/errors/issues/${incident.errorIssueId}` }]
			: [],
		incidentStartedAt: incident.firstTriggeredAt,
		incidentEndedAt: incident.resolvedAt,
	},
})
