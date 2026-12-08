import type { RailwayIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import {
	attentionOr,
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
import { RAILWAY_STATUS_READ } from "./railway"

// Railway's part of `/integrations` and `/sources/new`: a token, then its environments.

export const RAILWAY_SUMMARY: ProviderSummary<RailwayIntegrationStatus> = {
	id: "railway",
	statusRead: RAILWAY_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus =>
				!status.connected
					? NOT_CONNECTED
					: status.authFailed
						? { label: "Token rejected", variant: "crit" }
						: { label: countLabel(status.environments.length, "environment"), variant: "ok" },
			unavailableStatus,
		),
	overview: (slot) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				if (!status.connected) return CONNECT
				const failing = Arr.filter(
					status.environments,
					(environment) => environment.lastError != null,
				).length
				const issue = status.authFailed
					? "Token rejected"
					: failing > 0
						? `${countLabel(failing, "environment")} failing`
						: null
				return {
					kind: "connected",
					...attentionOr(issue),
					context: status.workspaceNames,
					stat: `${countLabel(status.environments.length, "environment")} polled`,
					lastSync: lastSyncOf(status.lastSyncedAt ?? null),
					issue,
				}
			},
			unavailableOverview,
		),
}
