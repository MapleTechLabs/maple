import { Array as Arr, String as Str } from "effect"

/**
 * The paths maple-ai serves on api's hostname, so `/mcp`'s OAuth issuer and resource ids never move.
 * Deployed stages attach them to maple-ai as zone routes, which Cloudflare runs ahead of api's custom
 * domain; api forwards the same paths over its binding where no route exists (dev stages, workers.dev).
 */
const EXACT_PATHS = ["/mcp"]
const PATH_PREFIXES = ["/mcp/", "/api/chat/", "/internal/chat/", "/internal/mcp/"]

/** Whether maple-ai serves `path`. A neighbour (`/mcp-x`, `/api/chatter`) stays on api. */
export const isAiRoutedPath = (path: string): boolean =>
	Arr.contains(EXACT_PATHS, path) || Arr.some(PATH_PREFIXES, (prefix) => Str.startsWith(prefix)(path))

/**
 * {@link isAiRoutedPath} as zone route patterns on `apiHost`; the zone is inferred from the hostname.
 * `/mcp?…` matches no route (Cloudflare matches the query too, and `/mcp*` would claim `/mcp-x`), so
 * it reaches api, whose forward still hands it to maple-ai: 45 of 80k `/mcp` calls in 3 days, 2026-11-29.
 */
export const aiZoneRoutes = (apiHost: string): Array<{ pattern: string }> => [
	...Arr.map(EXACT_PATHS, (path) => ({ pattern: `${apiHost}${path}` })),
	...Arr.map(PATH_PREFIXES, (prefix) => ({ pattern: `${apiHost}${prefix}*` })),
]
