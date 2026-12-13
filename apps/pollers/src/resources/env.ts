/**
 * The pollers Worker's config-sourced env, resolved as one `Config`. Holds third-party integration
 * OAuth/service-account credentials and digest/sweep settings, keeping them off `apps/alerting`.
 */
import { chatConnectorOutboundConfigKeys } from "@maple/chat-platform"
import type { MapleDomains, MapleRegion, MapleStage } from "@maple/infra/cloudflare"
import {
	cloudflareOAuthEnv,
	configKeysEnv,
	linearOAuthEnv,
	mapleServerEnv,
	merge,
	optionalPlain,
	planetScaleOAuthEnv,
	searchConsoleOAuthEnv,
	supabaseOAuthEnv,
} from "@maple/infra/env"
import * as Secrets from "@maple/infra/secrets"
import { Config, ConfigProvider, Effect, Option, String as Str } from "effect"

// Alchemy's env and dotenv providers omit empty leaf values, but their parent record still
// lists the declared keys. Restore only these two leaves so blank never means "all orgs".
export const preserveEmptyRolloutOverrides = (provider: ConfigProvider.ConfigProvider) =>
	ConfigProvider.make((path) =>
		Effect.gen(function* () {
			const node = yield* provider.load(path)
			if (node !== undefined || path.length !== 1) return node
			const key = path[0]
			if (key !== "MAPLE_POST_MERGE_CLUSTER_ORG" && key !== "MAPLE_POST_MERGE_CLUSTER_MODE") return node
			const parent = yield* provider.load(["MAPLE", "POST", "MERGE", "CLUSTER"])
			const field = key === "MAPLE_POST_MERGE_CLUSTER_ORG" ? "ORG" : "MODE"
			return parent?._tag === "Record" && parent.keys.has(field) ? ConfigProvider.makeValue("") : node
		}),
	)

// An absent override enables the production default. An explicitly blank one must never widen it.
export const postMergeClusterEnv = Config.all({
	org: Config.option(Config.String("MAPLE_POST_MERGE_CLUSTER_ORG")),
	mode: Config.option(Config.String("MAPLE_POST_MERGE_CLUSTER_MODE")),
}).pipe(
	Config.map(({ org, mode }): Record<string, string> => {
		const orgId = Option.getOrUndefined(Option.map(org, Str.trim))
		const selected = Option.getOrUndefined(Option.map(mode, Str.trim))
		if (orgId === "" || selected === "") return { MAPLE_POST_MERGE_CLUSTER_MODE: "off" }
		const overrides: Record<string, string> = {}
		if (orgId !== undefined) overrides.MAPLE_POST_MERGE_CLUSTER_ORG = orgId
		if (selected !== undefined) overrides.MAPLE_POST_MERGE_CLUSTER_MODE = selected
		return overrides
	}),
)

export const pollersConfiguredEnv = (stage: MapleStage, region: MapleRegion, domains: MapleDomains) =>
	merge(
		mapleServerEnv(stage, region, domains),
		searchConsoleOAuthEnv,
		// "1" runs crons on a non-prod stage (which otherwise skips them).
		optionalPlain("MAPLE_POLLERS_ALLOW_NONPROD"),
		optionalPlain("MAPLE_ALERTING_ALLOW_NONPROD"),
		postMergeClusterEnv,
		linearOAuthEnv,
		// `first_data_received` from the first data sweep; unset falls back to MAPLE_INGEST_KEY.
		Secrets.ProductEventsIngestKey.optional,
		cloudflareOAuthEnv,
		planetScaleOAuthEnv,
		supabaseOAuthEnv,
		// Sign-in for the Google Cloud metrics & security pollers; unset leaves their ticks a no-op.
		Secrets.GcpServiceAccountKey.optional,
		// Outbound config for `chat` destinations used by security finding overdue notices.
		configKeysEnv(chatConnectorOutboundConfigKeys),
	)
