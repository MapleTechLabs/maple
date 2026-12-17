import { CloudflareFeatureSwitches } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"

/** One of the `INTEGRATION_FEATURES.cloudflare` switches, as stored. */
export const CloudflareFeatureFlag = Schema.Literals([
	"httpTrafficEnabled",
	"firewallEnabled",
	"dnsEnabled",
	"workersEnabled",
	"queuesEnabled",
	"durableObjectsEnabled",
])

export type CloudflareFeatureFlag = typeof CloudflareFeatureFlag.Type

/** Every feature on: what an older API that sends no switches means. */
export const ALL_CLOUDFLARE_FEATURES = new CloudflareFeatureSwitches({
	httpTrafficEnabled: true,
	firewallEnabled: true,
	dnsEnabled: true,
	workersEnabled: true,
	queuesEnabled: true,
	durableObjectsEnabled: true,
})

export const ZoneSortKey = Schema.Literals(["name", "status", "requests"])

export type ZoneSortKey = typeof ZoneSortKey.Type

/** The hub's status read for Cloudflare, shared with the sidebar. */
export const CLOUDFLARE_STATUS_READ = {
	name: "LoadIntegrationsCloudflareStatus",
	read: (refresh: boolean) =>
		Effect.flatMap(IntegrationStatuses, (statuses) => statuses.cloudflare({ refresh })),
}

/** One account's zone choice as the "Manage zones" dialog edits it. */
export const ZoneChoice = Schema.Struct({
	accountId: Schema.String,
	accountName: Schema.NullOr(Schema.String),
	watchNewZones: Schema.Boolean,
	zones: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, watched: Schema.Boolean })),
})

export type ZoneChoice = typeof ZoneChoice.Type
