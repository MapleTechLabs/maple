/**
 * The alerting Worker's config-sourced env, resolved as one `Config`. Holds only what the core
 * observability lanes (alerts, errors, escalations, maintenance windows, service map
 * rollups) need; third-party integration pollers live in `apps/pollers`.
 */
import { chatConnectorOutboundConfigKeys } from "@maple/chat-platform"
import type { MapleDomains, MapleRegion, MapleStage } from "@maple/infra/cloudflare"
import {
	apnsEnv,
	configKeysEnv,
	coreServerEnv,
	githubAppSourceEnv,
	linearOAuthEnv,
	merge,
	optionalPlain,
	statusDomainsEnv,
	warehouseEnv,
} from "@maple/infra/env"
import * as Secrets from "@maple/infra/secrets"

export const alertingConfiguredEnv = (stage: MapleStage, region: MapleRegion, domains: MapleDomains) =>
	merge(
		coreServerEnv(stage, region, domains),
		warehouseEnv,
		// Error issues read the repository behind them.
		githubAppSourceEnv,
		// IncidentClassifier calls maple-ai's internal triage endpoint with this token.
		Secrets.InternalServiceToken.optional,
		// Custom domain checks in the status pages tick.
		statusDomainsEnv(stage, region),
		// "1" runs crons on a non-prod stage (which otherwise skips them).
		optionalPlain("MAPLE_ALERTING_ALLOW_NONPROD"),
		// The errors tick opens no issues for errors only this org's pull request previews saw.
		optionalPlain("MAPLE_INTERNAL_ORG_ID"),
		linearOAuthEnv,
		// Signs the chart image URL in notifications; unset sends them text-only.
		Secrets.ShareTokenHmacKey.optional,
		// Push for incidents.
		apnsEnv,
		// Outbound config for `chat` destinations' connectors.
		configKeysEnv(chatConnectorOutboundConfigKeys),
	)
