import { optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/**
 * Status page custom domains (Cloudflare for SaaS, docs/status-page-custom-domains.md): the
 * zone holding the custom hostnames, the hostname customers CNAME to, and the status Worker's
 * script name for the per-hostname route. Any of them unset: custom domains are unavailable.
 */
export const statusDomainsConfig = Config.all({
	MAPLE_STATUS_DOMAINS_ZONE_ID: optionalString("MAPLE_STATUS_DOMAINS_ZONE_ID"),
	MAPLE_STATUS_DOMAINS_CNAME_TARGET: optionalString("MAPLE_STATUS_DOMAINS_CNAME_TARGET"),
	MAPLE_STATUS_WORKER_NAME: optionalString("MAPLE_STATUS_WORKER_NAME"),
	MAPLE_CLOUDFLARE_API_BASE_URL: stringWithDefault(
		"MAPLE_CLOUDFLARE_API_BASE_URL",
		"https://api.cloudflare.com/client/v4",
	),
})

export const readStatusDomainsConfig = readOptionalConfig(statusDomainsConfig)
