// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connect flow of a source not on the shared steps (Vercel): its card to connect, its overview as
 * Go live, as `page/integrations/flow`'s `genericFlow`. The status reads it follows, per integration.
 */
import { Array as Arr } from "effect"
import type { IntegrationOverview } from "../../../../page/integrations/derive"
import type { StatusName } from "../../../../page/integrations/message"
import type { DataIntegration } from "../../../../route/data-integrations"
import { ReadIntegrationsClock } from "../../../queries/integrations"
import { STATUS_QUERY } from "../../integrations/hub-messages"
import type { FlowSpec, LiveHealth } from "./flow"

/** The providers whose card draws its own connect flow (`flow` props) and reports where it stands. */
const OWN_FLOW: ReadonlySet<DataIntegration> = new Set<DataIntegration>([
	"railway",
	"cloudflare",
	"github",
	"supabase",
	"prometheus",
	"warpstream",
	"planetscale",
	"gcp",
	"aws",
])

export const hasOwnFlow = (integration: DataIntegration): boolean => OWN_FLOW.has(integration)

export const genericFlowOf = (overview: IntegrationOverview): FlowSpec => {
	const connected = overview?.kind === "connected" ? (overview.context ?? "Connected") : null
	const live: LiveHealth =
		overview?.kind !== "connected" ? (connected === null ? "pending" : "healthy") : overview.health
	return {
		stages: ["connect", "live"],
		connected,
		chosen: null,
		live,
		hint: {
			connect: connected === null ? "Connect to continue." : "Connected. Next, go live.",
			choose: "",
			live:
				live === "healthy"
					? "Live. Data keeps arriving on its own."
					: "Saved. Safe to leave while it starts.",
		},
	}
}

/** The status slots an integration's overview reads. */
const STATUS_NAMES = {
	cloudflare: ["cloudflare"],
	prometheus: ["scrapeTargets"],
	warpstream: ["scrapeTargets"],
	planetscale: ["planetscale", "planetscaleDatabases"],
	gcp: ["gcp"],
	aws: ["aws"],
	railway: ["railway"],
	vercel: ["vercel"],
	supabase: ["supabase"],
	github: ["github"],
} satisfies Record<DataIntegration, ReadonlyArray<StatusName>>

type Args = { readonly props: { readonly orgId: string; readonly integration: DataIntegration } }

/** Read only while the generic flow follows that status (a provider's own flow reads its own). */
const follows =
	(name: StatusName) =>
	({ props }: Args) => {
		const names: ReadonlyArray<StatusName> = STATUS_NAMES[props.integration]
		return !hasOwnFlow(props.integration) && Arr.contains(names, name)
			? { orgId: props.orgId }
			: undefined
	}

export const flowQueries = {
	clock: { query: ReadIntegrationsClock, args: ({ props }: Args) => ({ orgId: props.orgId }) },
	cloudflare: { query: STATUS_QUERY.cloudflare, args: follows("cloudflare") },
	railway: { query: STATUS_QUERY.railway, args: follows("railway") },
	vercel: { query: STATUS_QUERY.vercel, args: follows("vercel") },
	planetscale: { query: STATUS_QUERY.planetscale, args: follows("planetscale") },
	planetscaleDatabases: { query: STATUS_QUERY.planetscaleDatabases, args: follows("planetscaleDatabases") },
	gcp: { query: STATUS_QUERY.gcp, args: follows("gcp") },
	aws: { query: STATUS_QUERY.aws, args: follows("aws") },
	supabase: { query: STATUS_QUERY.supabase, args: follows("supabase") },
	linear: { query: STATUS_QUERY.linear, args: follows("linear") },
	github: { query: STATUS_QUERY.github, args: follows("github") },
	searchConsole: { query: STATUS_QUERY.searchConsole, args: follows("searchConsole") },
	fleet: { query: STATUS_QUERY.fleet, args: follows("fleet") },
	chat: { query: STATUS_QUERY.chat, args: follows("chat") },
	scrapeTargets: { query: STATUS_QUERY.scrapeTargets, args: follows("scrapeTargets") },
	dataSources: { query: STATUS_QUERY.dataSources, args: follows("dataSources") },
} as const
