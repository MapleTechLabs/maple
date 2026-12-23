import { optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/** Base URL for PlanetScale's management API (overridable for tests). */
export const planetScaleApiBaseUrlConfig = stringWithDefault(
	"MAPLE_PLANETSCALE_API_BASE_URL",
	"https://api.planetscale.com",
)

// PlanetScale scopes are resource-prefixed (`<resource>:<action>`) and MUST be sent in the
// authorize request — the app's configured scopes are the allowed maximum, not an implicit default.
// Read-only on purpose: `write_databases`, which webhooks need, also resizes and reconfigures databases.
const DEFAULT_PLANETSCALE_OAUTH_SCOPES =
	"user:read_organizations organization:read_organization organization:read_invoices organization:read_databases organization:read_branches organization:read_backups organization:read_comments organization:read_deploy_requests branch:read_branch"

export const planetScaleOAuthConfig = Config.all({
	PLANETSCALE_OAUTH_CLIENT_ID: optionalString("PLANETSCALE_OAUTH_CLIENT_ID"),
	// Canonical authorize host per PlanetScale's own OAuth discovery doc
	// (https://auth.planetscale.com/.well-known/oauth-authorization-server).
	PLANETSCALE_OAUTH_AUTHORIZE_URL: stringWithDefault(
		"PLANETSCALE_OAUTH_AUTHORIZE_URL",
		"https://app.planetscale.com/oauth/authorize",
	),
	PLANETSCALE_OAUTH_TOKEN_URL: stringWithDefault(
		"PLANETSCALE_OAUTH_TOKEN_URL",
		"https://auth.planetscale.com/oauth/token",
	),
	/** OAuth token introspection (`/oauth/token/info`) — consulted when the v1 API rejects a fresh token. */
	PLANETSCALE_OAUTH_TOKEN_INFO_URL: stringWithDefault(
		"PLANETSCALE_OAUTH_TOKEN_INFO_URL",
		"https://auth.planetscale.com/oauth/token/info",
	),
	PLANETSCALE_OAUTH_SCOPES: stringWithDefault("PLANETSCALE_OAUTH_SCOPES", DEFAULT_PLANETSCALE_OAUTH_SCOPES),
	MAPLE_PLANETSCALE_API_BASE_URL: planetScaleApiBaseUrlConfig,
})

export const readPlanetScaleApiBaseUrl = readOptionalConfig(planetScaleApiBaseUrlConfig)
export const readPlanetScaleOAuthConfig = readOptionalConfig(planetScaleOAuthConfig)
