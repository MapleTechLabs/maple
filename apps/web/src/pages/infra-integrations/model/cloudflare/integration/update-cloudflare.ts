import { type CloudflareIntegrationStatus } from "@maple/domain/http"
import { ALL_CLOUDFLARE_FEATURES } from "./cloudflare"

/** The switches as saved: every feature on until the status says otherwise. */
export const savedCloudflareFeatures = (status: CloudflareIntegrationStatus | null) =>
	status?.features ?? ALL_CLOUDFLARE_FEATURES
