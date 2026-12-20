import { optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config } from "effect"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const supabaseOAuthConfig = Config.all({
	/** Supabase Management API OAuth app. Unset alongside secret: reads as not configured. */
	SUPABASE_OAUTH_CLIENT_ID: optionalString("SUPABASE_OAUTH_CLIENT_ID"),
	/** Base URL for the Supabase Management API, OAuth endpoints included (overridable for tests). */
	MAPLE_SUPABASE_API_BASE_URL: stringWithDefault("MAPLE_SUPABASE_API_BASE_URL", "https://api.supabase.com"),
})

export const readSupabaseOAuthConfig = readOptionalConfig(supabaseOAuthConfig)
