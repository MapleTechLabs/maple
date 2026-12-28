import type { V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import {
	attentionOr,
	type CardStatus,
	fold,
	type IntegrationOverview,
	isoMs,
	lastSyncOf,
	maxMs,
	unavailableOverview,
	unavailableStatus,
} from "../../../../integrations/model/overview"
import type { ProviderSummary } from "../../../../integrations/model/provider"
import { scrapeOverview, scrapeStatus } from "../../../../integrations/model/scrape-overview"
import { metricsAuthOf, metricsLastCollectedAt, metricsLastError } from "../setup-steps"
import { PLANETSCALE_STATUS_READ } from "./planetscale"

// PlanetScale's part of `/integrations` and `/sources/new`: the OAuth grant, the organization
// picker, branch metrics (API or service token) and the watch for the first metrics.

export const PLANETSCALE_SUMMARY: ProviderSummary<V2PlanetScaleIntegration> = {
	id: "planetscale",
	statusRead: PLANETSCALE_STATUS_READ,
	cardStatus: (slot, { statuses }) =>
		fold(
			slot,
			(status): CardStatus | null =>
				status.connected
					? {
							label: status.organization ?? "Connected",
							variant: metricsLastError(status) !== null ? "warn" : "ok",
						}
					: scrapeStatus(statuses, "planetscale"),
			unavailableStatus,
		),
	overview: (slot, { statuses }) => {
		const dbCount = fold(
			statuses.planetscaleDatabases,
			(response): number | null => response.databases.length,
			() => null,
		)
		return fold(
			slot,
			(status): IntegrationOverview => {
				if (!status.connected) return scrapeOverview(statuses, "planetscale")
				const issue =
					status.revoked_at !== null
						? "Reconnect PlanetScale"
						: status.pending_org_selection
							? "Finish organization selection"
							: metricsLastError(status) !== null
								? metricsAuthOf(status) === "api"
									? "Metrics polling failing"
									: "Scrape failing"
								: status.last_inventory_error != null
									? "Inventory failing"
									: null
				return {
					kind: "connected",
					...attentionOr(issue),
					context: status.organization,
					stat:
						dbCount !== null && dbCount > 0
							? `${countLabel(dbCount, "database")} tracked`
							: status.metrics_enabled === false
								? null
								: metricsAuthOf(status) === "api" || status.scrape_target?.enabled === true
									? "Branch metrics on"
									: null,
					lastSync: lastSyncOf(
						maxMs(Arr.map([metricsLastCollectedAt(status), status.last_inventory_at], isoMs)),
					),
					issue,
				}
			},
			unavailableOverview,
		)
	},
}
