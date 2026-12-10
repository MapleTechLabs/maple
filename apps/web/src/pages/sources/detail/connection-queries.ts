// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The integration status reads a source's Connection declares: the header reads every one (its
 * Connect follows the integration's overview); the card only Cloudflare's, for its disconnect key.
 * Both share the island's cache with the card's own reads.
 */
import { ReadIntegrationsClock } from "../../../queries/integrations"
import { STATUS_QUERY } from "../../integrations/hub-messages"

type Args = { readonly props: { readonly orgId: string; readonly part: "card" | "actions" } }

const onHeader = ({ props }: Args) => (props.part === "actions" ? { orgId: props.orgId } : undefined)

export const connectionQueries = {
	/** The integrations page's clock, which its cards' relative times read, as the Foldkit embed read it. */
	clock: { query: ReadIntegrationsClock, args: ({ props }: Args) => ({ orgId: props.orgId }) },
	cloudflare: { query: STATUS_QUERY.cloudflare, args: ({ props }: Args) => ({ orgId: props.orgId }) },
	railway: { query: STATUS_QUERY.railway, args: onHeader },
	vercel: { query: STATUS_QUERY.vercel, args: onHeader },
	planetscale: { query: STATUS_QUERY.planetscale, args: onHeader },
	planetscaleDatabases: { query: STATUS_QUERY.planetscaleDatabases, args: onHeader },
	gcp: { query: STATUS_QUERY.gcp, args: onHeader },
	aws: { query: STATUS_QUERY.aws, args: onHeader },
	supabase: { query: STATUS_QUERY.supabase, args: onHeader },
	linear: { query: STATUS_QUERY.linear, args: onHeader },
	github: { query: STATUS_QUERY.github, args: onHeader },
	searchConsole: { query: STATUS_QUERY.searchConsole, args: onHeader },
	fleet: { query: STATUS_QUERY.fleet, args: onHeader },
	chat: { query: STATUS_QUERY.chat, args: onHeader },
	scrapeTargets: { query: STATUS_QUERY.scrapeTargets, args: onHeader },
	dataSources: { query: STATUS_QUERY.dataSources, args: onHeader },
} as const
