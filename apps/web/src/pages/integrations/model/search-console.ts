import { type SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Effect, Array as Arr } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"

/** The hub's status read for Search Console, shared with the headers. */
export const SEARCH_CONSOLE_STATUS_READ = {
	name: "LoadIntegrationsSearchConsoleStatus",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.integrations.searchConsoleStatus()),
}

/** The saved, enabled properties: what the importer reads. */
export const savedSelection = (status: SearchConsoleIntegrationStatus): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(status.sites, (site) => site.enabled),
		(site) => site.siteUrl,
	)

/** Google's permission level, as the picker labels it. */
export const permissionLabel = (permissionLevel: string): string => {
	switch (permissionLevel) {
		case "siteOwner":
			return "Owner"
		case "siteFullUser":
			return "Full user"
		case "siteRestrictedUser":
			return "Restricted user"
		case "siteUnverifiedUser":
			return "Unverified"
		default:
			return permissionLevel
	}
}
