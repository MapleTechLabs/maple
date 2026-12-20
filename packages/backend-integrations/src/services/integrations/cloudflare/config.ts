import { optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/**
 * Base URL for Cloudflare's REST API. Deliberately NOT named CLOUDFLARE_API_BASE_URL —
 * wrangler treats that env var as an override for its own API endpoint, so under
 * `wrangler dev --env-file` it would hijack wrangler's control-plane calls too.
 */
export const cloudflareApiBaseUrlConfig = stringWithDefault(
	"MAPLE_CLOUDFLARE_API_BASE_URL",
	"https://api.cloudflare.com/client/v4",
)

// Cloudflare OAuth scope ids are DOT-delimited (mirroring API-token permission names;
// registry: GET /client/v4/oauth/scopes). The client may only request scopes it was
// created with — keep the OAuth client's granted set in sync with this list.
// `offline_access` is deliberately NOT in this list (`startConnect` appends it).
const DEFAULT_CLOUDFLARE_OAUTH_SCOPES =
	"account-settings.read account-analytics.read analytics.read zone.read workers-observability.write workers-observability-telemetry.write workers-scripts.read workers-scripts.write query-cache.read"

export const cloudflareOAuthConfig = Config.all({
	CLOUDFLARE_OAUTH_CLIENT_ID: optionalString("CLOUDFLARE_OAUTH_CLIENT_ID"),
	CLOUDFLARE_OAUTH_SCOPES: stringWithDefault("CLOUDFLARE_OAUTH_SCOPES", DEFAULT_CLOUDFLARE_OAUTH_SCOPES),
	CLOUDFLARE_OAUTH_AUTHORIZE_URL: stringWithDefault(
		"CLOUDFLARE_OAUTH_AUTHORIZE_URL",
		"https://dash.cloudflare.com/oauth2/auth",
	),
	CLOUDFLARE_OAUTH_TOKEN_URL: stringWithDefault(
		"CLOUDFLARE_OAUTH_TOKEN_URL",
		"https://dash.cloudflare.com/oauth2/token",
	),
	CLOUDFLARE_OAUTH_REVOKE_URL: stringWithDefault(
		"CLOUDFLARE_OAUTH_REVOKE_URL",
		"https://dash.cloudflare.com/oauth2/revoke",
	),
	MAPLE_CLOUDFLARE_API_BASE_URL: cloudflareApiBaseUrlConfig,
})

export const readCloudflareApiBaseUrl = readOptionalConfig(cloudflareApiBaseUrlConfig)
export const readCloudflareOAuthConfig = readOptionalConfig(cloudflareOAuthConfig)
