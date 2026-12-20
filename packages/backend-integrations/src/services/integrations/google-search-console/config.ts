import { optionalString } from "@maple/infra/config-helpers"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/** Google OAuth client for the Search Console integration; unset means it is unavailable. */
export const googleSearchConsoleClientIdConfig = optionalString("GOOGLE_SEARCH_CONSOLE_CLIENT_ID")
export const readGoogleSearchConsoleClientId = readOptionalConfig(googleSearchConsoleClientIdConfig)
