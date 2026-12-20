import { optionalString } from "@maple/infra/config-helpers"
import { readOptionalConfig } from "@maple/backend-platform/config-read"

/**
 * Maple's own Google service account. Customers grant it permission to impersonate the
 * metrics reader their setup script creates. Unset: the GCP integration is logs-only.
 */
export const gcpServiceAccountEmailConfig = optionalString("MAPLE_GCP_SERVICE_ACCOUNT_EMAIL")
export const readGcpServiceAccountEmail = readOptionalConfig(gcpServiceAccountEmailConfig)
