import type { CloudflareIntegrationStatus } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import {
	attentionOr,
	type CardStatus,
	CONNECT,
	fold,
	type IntegrationOverview,
	lastSyncOf,
	maxMs,
	NOT_CONNECTED,
	unavailableOverview,
	unavailableStatus,
} from "../../../../integrations/model/overview"
import type { ProviderSummary } from "../../../../integrations/model/provider"
import { CLOUDFLARE_STATUS_READ } from "./cloudflare"
import { isAccountScoped, isWatched } from "./cloudflare-derive"

// Cloudflare's part of `/integrations` and `/sources/new`: the OAuth grant, its prime, the zone
// board and Workers card, and "Manage zones".

export const CLOUDFLARE_SUMMARY: ProviderSummary<CloudflareIntegrationStatus> = {
	id: "cloudflare",
	statusRead: CLOUDFLARE_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus =>
				status.connected ? { label: "Connected", variant: "ok" } : NOT_CONNECTED,
			unavailableStatus,
		),
	overview: (slot) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				if (!status.connected) return CONNECT
				const zones = status.zones
				const enabledZones = Arr.filter(zones, (zone) => zone.enabled).length
				const erroringZones = Arr.filter(
					zones,
					(zone) => zone.enabled && zone.lastError != null,
				).length
				const zonesRefused = Arr.some(
					zones,
					(zone) => isWatched(zone) && isAccountScoped(zone.lastError ?? null),
				)
				// A refusal switches Workers off as well, and can hit them alone while zones stream.
				const workersError = status.workers?.lastError ?? null
				const workersFailing =
					workersError !== null &&
					(status.workers?.enabled === true || isAccountScoped(workersError))
				const issue = !status.analyticsCapable
					? "Update access"
					: zonesRefused
						? "Traffic collection paused"
						: erroringZones > 0
							? `${countLabel(erroringZones, "zone")} erroring`
							: workersFailing
								? "Workers sync failing"
								: null
				const statParts = [
					...(zones.length > 0
						? [`${enabledZones} of ${countLabel(zones.length, "zone")} streaming`]
						: []),
					...(status.workers?.enabled === true ? ["Workers"] : []),
				]
				return {
					kind: "connected",
					...attentionOr(issue),
					context: status.accountName,
					stat: statParts.length > 0 ? Arr.join(statParts, " · ") : null,
					lastSync: lastSyncOf(
						maxMs([...Arr.map(zones, (zone) => zone.lastSyncedAt), status.workers?.lastSyncedAt]),
					),
					issue,
				}
			},
			unavailableOverview,
		),
}
