import { optionalString } from "@maple/infra/config-helpers"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

export const linearOAuthClientIdConfig = optionalString("LINEAR_OAUTH_CLIENT_ID")
export const readLinearOAuthClientId = readOptionalConfig(linearOAuthClientIdConfig)
