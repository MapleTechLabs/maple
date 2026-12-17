import { Effect } from "effect"
import { McpServer } from "effect/ai"
import type { McpToolOutputs } from "@maple/domain/mcp-outputs"
import { appHtml } from "./maple-app.generated"

export const appUri = "ui://maple/investigate-v1.html"
const tools: ReadonlySet<string> = new Set([
	"inspect_trace",
	"query_data",
	"find_slow_traces",
	"search_traces",
	"search_logs",
	"service_map",
	"get_dashboard",
	"preview_dashboard",
	"inspect_chart_data",
] satisfies Array<keyof typeof McpToolOutputs>)

// Our stateless HTTP requests don't carry the initialize capabilities. Keep
// identical tool contracts and text for hosts that ignore UI metadata.
export const appToolMetadata = (name: string) =>
	tools.has(name) ? { _meta: { ui: { resourceUri: appUri }, "ui/resourceUri": appUri } } : {}

export const MapleAppResource = McpServer.resource({
	uri: appUri,
	name: "Maple investigation",
	mimeType: "text/html;profile=mcp-app",
	description: "Interactive telemetry views for Maple tool results",
	content: Effect.succeed(appHtml),
})
