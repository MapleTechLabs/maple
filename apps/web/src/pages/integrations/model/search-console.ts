import { SearchConsoleAvailableSitesResponse, type SearchConsoleIntegrationStatus } from "@maple/domain/http"
import { Effect, Schema, Array as Arr } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../../platform/api-clients"

export const SearchConsoleCardModel = Schema.Struct({
	/** The Google account's properties, live from Google. */
	sites: KeyedSchema(SearchConsoleAvailableSitesResponse, LoadFailure),
	/** The picker's unsaved choice; null follows the saved selection. */
	draft: Schema.NullOr(Schema.Array(Schema.String)),
	/** True from a save's start until the status re-read after it lands. */
	isSaving: Schema.Boolean,
	/** The save landed; the status re-read it asked for is still out. */
	isSettling: Schema.Boolean,
})

export type SearchConsoleCardModel = typeof SearchConsoleCardModel.Type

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
