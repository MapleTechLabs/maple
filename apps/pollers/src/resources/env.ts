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

export const pollersConfiguredEnv = (stage: MapleStage, region: MapleRegion, domains: MapleDomains) =>
	merge(
		mapleServerEnv(stage, region, domains),
		searchConsoleOAuthEnv,
		// "1" runs crons on a non-prod stage (which otherwise skips them).
		optionalPlain("MAPLE_POLLERS_ALLOW_NONPROD"),
		optionalPlain("MAPLE_ALERTING_ALLOW_NONPROD"),
		optionalPlain("MAPLE_POST_MERGE_CLUSTER_ORG"),
		optionalPlain("MAPLE_POST_MERGE_CLUSTER_MODE"),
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
