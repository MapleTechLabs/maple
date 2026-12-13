import type { StatusPageComponentStatus } from "@maple/primitives"
import {
	overallStatus,
	type StatusPageFreshness,
	type StatusPagePublicSnapshot,
	type StatusPageSnapshotIncident,
} from "@maple/domain/status-page"
import { activeIncidents } from "./select"
import { DateTime, Array as Arr } from "effect"

/** statuspage.io's page indicator for the overall status. */
export const STATUS_INDICATOR = {
	operational: { indicator: "none", description: "All Systems Operational" },
	maintenance: { indicator: "maintenance", description: "Service Under Maintenance" },
	degraded: { indicator: "minor", description: "Partially Degraded Service" },
	partial_outage: { indicator: "major", description: "Partial System Outage" },
	major_outage: { indicator: "critical", description: "Major System Outage" },
} as const satisfies Record<StatusPageComponentStatus, { indicator: string; description: string }>

const COMPONENT_STATUS = {
	operational: "operational",
	maintenance: "under_maintenance",
	degraded: "degraded_performance",
	partial_outage: "partial_outage",
	major_outage: "major_outage",
} as const satisfies Record<StatusPageComponentStatus, string>

const iso = (ms: number | null): string | null =>
	ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms))

const incidentJson = (incident: StatusPageSnapshotIncident) => ({
	id: incident.id,
	name: incident.title,
	status: incident.status,
	impact: incident.impact,
	created_at: iso(incident.startedAt),
	started_at: iso(incident.startedAt),
	updated_at: iso(incident.updates[0]?.at ?? incident.startedAt),
	resolved_at: iso(incident.resolvedAt),
	component_ids: incident.componentIds,
	incident_updates: Arr.map(incident.updates, (update) => ({
		id: update.id,
		status: update.status,
		body: update.body,
		created_at: iso(update.at),
	})),
})

/**
 * A statuspage.io-style `summary.json`, plus whether live checks are delayed. `pageUrl` is the
 * page's canonical address (its custom domain once active), published as `status_url`.
 */
export const renderStatusJson = (
	snapshot: StatusPagePublicSnapshot,
	freshness: StatusPageFreshness,
	pageUrl: string,
) => {
	const overall = overallStatus(snapshot)
	const active = activeIncidents(snapshot)
	return {
		page: {
			id: snapshot.pageId,
			name: snapshot.page.name,
			url: snapshot.page.websiteUrl,
			status_url: pageUrl,
			time_zone: "Etc/UTC",
			updated_at: iso(freshness.updatedAt),
		},
		status: { ...STATUS_INDICATOR[overall], delayed: freshness._tag === "delayed" },
		components: Arr.map(snapshot.components, (component) => ({
			id: component.id,
			name: component.name,
			description: component.description,
			group: component.group,
			status: COMPONENT_STATUS[component.status],
		})),
		incidents: Arr.map(
			Arr.filter(active, (incident) => incident.kind === "incident"),
			incidentJson,
		),
		scheduled_maintenances: Arr.map(
			Arr.filter(
				snapshot.incidents,
				(incident) => incident.kind === "maintenance" && incident.status !== "completed",
			),
			(incident) => ({
				...incidentJson(incident),
				scheduled_for: iso(incident.scheduledStart),
				scheduled_until: iso(incident.scheduledEnd),
			}),
		),
		updated_at: iso(freshness.updatedAt),
	}
}
