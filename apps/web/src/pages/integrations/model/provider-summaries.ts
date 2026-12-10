import { String as Str } from "effect"
import type * as Keyed from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AWS_SUMMARY } from "../../infra-integrations/model/aws/integration/aws-provider"
import { CLOUDFLARE_SUMMARY } from "../../infra-integrations/model/cloudflare/integration/cloudflare-provider"
import { GCP_SUMMARY } from "../../infra-integrations/model/gcp/integration/gcp-provider"
import { PLANETSCALE_SUMMARY } from "../../infra-integrations/model/planetscale/integration/planetscale-provider"
import { RAILWAY_SUMMARY } from "../../infra-integrations/model/railway/integration/railway-provider"
import { SUPABASE_SUMMARY } from "../../infra-integrations/model/supabase/integration/supabase-provider"
import { VERCEL_SUMMARY } from "../../infra-integrations/model/vercel/integration/vercel-provider"
import type { ProviderId } from "../../../kit/providers"
import type { ChatIntegrationId, IntegrationId } from "./catalog"
import { CHAT_SUMMARY } from "./chat-provider"
import { FLEET_SUMMARY } from "./fleet/fleet-provider"
import { GITHUB_SUMMARY } from "./github-provider"
import { LINEAR_SUMMARY } from "./linear-provider"
import type { Statuses } from "./model"
import type { CardStatus, IntegrationOverview } from "./overview"
import { PROMETHEUS_SUMMARY } from "./prometheus-provider"
import type { ProviderSummary, StatusContext } from "./provider"
import { SEARCH_CONSOLE_SUMMARY } from "./search-console-provider"

// Each page id's header badge and catalog row, read from the hub's status slots.

/** A provider's summary closed over its `Statuses` slot. */
export type MountedSummary = Readonly<{
	cardStatus: (statuses: Statuses, context: Omit<StatusContext, "statuses">) => CardStatus | null
	overview: (statuses: Statuses, context: Omit<StatusContext, "statuses">) => IntegrationOverview
}>

const mounted = <K extends keyof Statuses, S>(
	summary: ProviderSummary<S>,
	slot: (statuses: Statuses) => Statuses[K] & Keyed.Keyed<S, LoadFailure>,
): MountedSummary => ({
	cardStatus: (statuses, context) => summary.cardStatus(slot(statuses), { ...context, statuses }),
	overview: (statuses, context) => summary.overview(slot(statuses), { ...context, statuses }),
})

const PROMETHEUS_MOUNTED = mounted(PROMETHEUS_SUMMARY, (statuses) => statuses.scrapeTargets)

const SUMMARY_OF = {
	railway: mounted(RAILWAY_SUMMARY, (statuses) => statuses.railway),
	supabase: mounted(SUPABASE_SUMMARY, (statuses) => statuses.supabase),
	"google-search-console": mounted(SEARCH_CONSOLE_SUMMARY, (statuses) => statuses.searchConsole),
	linear: mounted(LINEAR_SUMMARY, (statuses) => statuses.linear),
	chat: mounted(CHAT_SUMMARY, (statuses) => statuses.chat),
	vercel: mounted(VERCEL_SUMMARY, (statuses) => statuses.vercel),
	planetscale: mounted(PLANETSCALE_SUMMARY, (statuses) => statuses.planetscale),
	cloudflare: mounted(CLOUDFLARE_SUMMARY, (statuses) => statuses.cloudflare),
	fleet: mounted(FLEET_SUMMARY, (statuses) => statuses.fleet),
	github: mounted(GITHUB_SUMMARY, (statuses) => statuses.github),
	prometheus: PROMETHEUS_MOUNTED,
	warpstream: PROMETHEUS_MOUNTED,
	aws: mounted(AWS_SUMMARY, (statuses) => statuses.aws),
	gcp: mounted(GCP_SUMMARY, (statuses) => statuses.gcp),
} satisfies { readonly [K in ProviderId | "chat"]: MountedSummary }

/** `chat-<connector>` pages all read the chat status. */
export const isChatIntegration = (id: IntegrationId): id is ChatIntegrationId => Str.startsWith("chat-")(id)

export const providerSummaryOf = (id: IntegrationId): MountedSummary =>
	SUMMARY_OF[isChatIntegration(id) ? "chat" : id]
