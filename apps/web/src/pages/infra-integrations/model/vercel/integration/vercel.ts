import { type VercelIntegrationStatus } from "@maple/domain/http"
import { Number as Num, Effect } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"

// `VercelIntegrationCard` and `VercelConfigure`: state and writes.

export const VERCEL_CONFIGURE_DIALOG_ID = "vercel-configure"

export const VERCEL_TOKENS_URL = "https://vercel.com/account/settings/tokens"

/** The hub's status read for Vercel. */
export const VERCEL_STATUS_READ = {
	name: "LoadIntegrationsVercelStatus",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.integrations.vercelStatus()),
}

/** Until the first sync lands, re-read often enough to see the drains and projects arrive. */
export const VERCEL_SETTLING_REFRESH_MS = 15_000

/** A first sync that has not succeeded by then is a failure the card shows, not something to poll for. */
const SETTLING_WINDOW_MS = Num.multiply(10, 60_000)

/** The first connected, not rejected, not yet synced 10 minutes: worth re-reading every 15 s. */
export const isVercelSettling = (status: VercelIntegrationStatus, nowMs: number): boolean =>
	status.connected &&
	!status.authFailed &&
	status.lastSuccessAt === null &&
	status.connectedAt !== null &&
	Num.subtract(nowMs, status.connectedAt) < SETTLING_WINDOW_MS
