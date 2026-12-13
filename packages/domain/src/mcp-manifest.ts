import { Number as Num, String as Str } from "effect"
/**
 * The MCP registry `server.json` document for Maple's hosted MCP server.
 *
 * One definition, served from three places so they cannot drift: the API at
 * `/.well-known/mcp.json` (+ `/.well-known/mcp/server.json`), the marketing
 * site at the same paths, and — eventually — the public MCP registry. The
 * shape follows the registry schema referenced by `$schema`; the constraints
 * worth knowing are `name` (reverse-DNS namespace + `/` + server, 3–200
 * chars), `description` (1–100 chars), and a required `version`.
 *
 * Effect-free on purpose: the landing site renders this at build time and the
 * API worker's top-level module scope has to stay cheap (see `worker.ts`).
 */

export const MCP_SERVER_JSON_SCHEMA =
	"https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"

/** Reverse-DNS registry name: `maple.dev` → `dev.maple`. */
export const MAPLE_MCP_SERVER_NAME = "dev.maple/maple"

/** The `version` the MCP server advertises in `initialize` (`apps/ai/src/mcp/app.ts`). */
export const MAPLE_MCP_SERVER_VERSION = "1.0.0"

export const MAPLE_MCP_SERVER_DESCRIPTION =
	"Query Maple traces, logs, metrics, errors, dashboards, and alerts over the Model Context Protocol."

export interface MapleMcpManifestOptions {
	/**
	 * Origin of the API worker that serves `/mcp`, e.g. `https://api.maple.dev`.
	 *
	 * Must come from configuration (`MAPLE_API_BASE_URL`, or the landing site's
	 * build-time `API_ORIGIN`) — NEVER from the request's `Host`/`X-Forwarded-*`
	 * headers. The manifest tells clients to send a Maple bearer token to this
	 * origin, and it is served publicly cacheable, so a request-derived value is
	 * a credential-redirection primitive for anyone who can forge a header.
	 */
	readonly apiBaseUrl: string
	/** Origin of the marketing/docs site. Defaults to production. */
	readonly siteUrl?: string | undefined
}

const trimTrailingSlash = (url: string) => {
	let end = url.length
	while (end > 0 && url[Num.decrement(end)] === "/") end = Num.decrement(end)
	return Str.slice(0, end)(url)
}

export const mapleMcpServerManifest = ({
	apiBaseUrl,
	siteUrl = "https://maple.dev",
}: MapleMcpManifestOptions) => {
	const api = trimTrailingSlash(apiBaseUrl)
	const site = trimTrailingSlash(siteUrl)
	return {
		$schema: MCP_SERVER_JSON_SCHEMA,
		name: MAPLE_MCP_SERVER_NAME,
		title: "Maple",
		description: MAPLE_MCP_SERVER_DESCRIPTION,
		version: MAPLE_MCP_SERVER_VERSION,
		websiteUrl: `${site}/features/ai-mcp-integration`,
		repository: {
			url: "https://github.com/MapleTechLabs/maple",
			source: "github",
			subfolder: "apps/api",
		},
		icons: [
			{
				src: `${site}/logo192.png`,
				mimeType: "image/png",
				sizes: ["192x192"],
			},
		],
		remotes: [
			{
				type: "streamable-http",
				url: `${api}/mcp`,
				headers: [
					{
						name: "Authorization",
						description:
							"`Bearer <Maple API key>` (`maple_ak_…`, created under Settings → Keys). Omit it to use OAuth instead: the server advertises its authorization server at `/.well-known/oauth-protected-resource/mcp`.",
						isRequired: false,
						isSecret: true,
					},
				],
			},
		],
	} as const
}

/**
 * Which entry point drove this tool call.
 *
 * The surfaces share one dispatcher, and until this existed none of them were
 * distinguishable in telemetry: the public-vs-internal traffic split had to be
 * inferred from the ratio of `tools/call` spans to executor spans. Required
 * rather than defaulted, for the same reason `tenant` is — a caller that forgets
 * it should not silently be counted as somebody else.
 *
 * It lives in the domain because the audit log records it, and the audit log is
 * read by a Worker that does not itself run any of these surfaces.
 */
export type McpToolSurface =
	/** The public MCP transport (`mcp/server.ts`). */
	| "mcp"
	/** In-process agent turns: investigations, their follow-ups and pull request review (`chat/turn-runner.ts`). */
	| "chat"
	/**
	 * The chat-platform bot, which runs the same agent engine as `chat` but answers into a channel
	 * anyone in it can post to. Its own surface rather than `chat` so it can be offered less than an
	 * internal one: see `AGENT_SURFACES` in `apps/ai/src/mcp/tools/types.ts`.
	 */
	| "bot"
	/**
	 * The bot answering someone Maple cannot name: a connector with no account linking. Offered
	 * only the read tools listed for it (`surfaceAdmits`, same file as above).
	 */
	| "bot_anonymous"
	/** Retired agent workflow passes. Kept so already-audited rows stay readable. */
	| "workflow"
	/** Retired worker-to-worker internal RPC. Kept so already-audited rows stay readable. */
	| "rpc"
