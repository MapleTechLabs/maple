import type { SupabaseIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import {
	attentionOr,
	type CardStatus,
	CONNECT,
	fold,
	type IntegrationOverview,
	lastSyncOf,
	NOT_CONFIGURED,
	NOT_CONNECTED,
	UNCONFIGURED,
	unavailableOverview,
	unavailableStatus,
} from "../../../../integrations/model/overview"
import type { ProviderSummary } from "../../../../integrations/model/provider"
import { SUPABASE_STATUS_READ } from "./supabase"

// Supabase's part of `/integrations` and `/sources/new`: an organization's projects and their switches.

export const SUPABASE_SUMMARY: ProviderSummary<SupabaseIntegrationStatus> = {
	id: "supabase",
	statusRead: SUPABASE_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus =>
				!status.configured
					? NOT_CONFIGURED
					: !status.connected
						? NOT_CONNECTED
						: status.revoked
							? { label: "Access revoked", variant: "crit" }
							: { label: status.organization?.name ?? "Connected", variant: "ok" },
			unavailableStatus,
		),
	overview: (slot) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				if (!status.configured) return UNCONFIGURED
				if (!status.connected) return CONNECT
				const failing = Arr.filter(
					status.projects,
					(project) =>
						(project.logsEnabled && project.logsError !== null) ||
						(project.logDrainEnabled && project.logDrainError !== null),
				).length
				const issue = status.revoked
					? "Reconnect to resume"
					: status.lastDiscoveryError !== null
						? "Project discovery failing"
						: failing > 0
							? `Logs failing for ${countLabel(failing, "project")}`
							: null
				const collecting = Arr.filter(status.projects, (project) => project.metricsEnabled).length
				return {
					kind: "connected",
					...attentionOr(issue),
					context: status.organization?.name ?? null,
					stat: `${countLabel(status.projects.length, "project")} · ${collecting} collecting metrics`,
					lastSync: lastSyncOf(status.lastDiscoveryAt),
					issue,
				}
			},
			unavailableOverview,
		),
}
