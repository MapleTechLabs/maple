import type { VercelIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import {
	type CardStatus,
	CONNECT,
	fold,
	type IntegrationOverview,
	lastSyncOf,
	NOT_CONNECTED,
	unavailableOverview,
	unavailableStatus,
} from "../../../../integrations/model/overview"
import type { ProviderSummary } from "../../../../integrations/model/provider"
import { VERCEL_STATUS_READ } from "./vercel"
import { scopeLabel, signalsLabel, vercelHealth, vercelIssues } from "./vercel-model"

// Vercel's part of `/integrations`: a team token, the drains it creates and the configure dialog.

const STATE_LABEL = { attention: "Needs attention", pending: "Syncing", healthy: "Healthy" } as const

export const VERCEL_SUMMARY: ProviderSummary<VercelIntegrationStatus> = {
	id: "vercel",
	statusRead: VERCEL_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus =>
				!status.connected
					? NOT_CONNECTED
					: status.authFailed
						? { label: "Token rejected", variant: "crit" }
						: vercelIssues(status).length > 0
							? { label: "Needs attention", variant: "warn" }
							: { label: status.team?.name ?? "Connected", variant: "ok" },
			unavailableStatus,
		),
	overview: (slot) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				if (!status.connected) return CONNECT
				const issues = vercelIssues(status)
				const health = vercelHealth(status)
				return {
					kind: "connected",
					health,
					stateLabel: STATE_LABEL[health],
					context: status.team?.name ?? null,
					stat: `${signalsLabel(status)} · ${scopeLabel(status)}`,
					lastSync: lastSyncOf(status.lastSuccessAt, "checked"),
					issue: status.authFailed
						? "Token rejected"
						: issues.length > 0
							? `${countLabel(issues.length, "drain")} failing`
							: null,
				}
			},
			unavailableOverview,
		),
}
