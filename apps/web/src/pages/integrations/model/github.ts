import { Effect } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"

/** The hub's status read for GitHub. */
export const GITHUB_STATUS_READ = {
	name: "LoadIntegrationsGithubStatus",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.integrations.githubStatus()),
}
