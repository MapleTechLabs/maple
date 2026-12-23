import type { OrgLinks } from "@maple/backend-core/org/OrgProductService"
import { Array as Arr, Context, Effect, Record as Rec } from "effect"
import type { ToolDoc } from "./tool-doc"

/**
 * The dashboard page that shows a result, as its path and query. The registry puts the org's own
 * dashboard in front, so an agent can hand the person it works for a link to what it read.
 */
export const dashboardPage = (
	segments: ReadonlyArray<string>,
	search: Readonly<Record<string, string | undefined>> = {},
): string => {
	const query = new URLSearchParams(
		Arr.flatMap(Rec.toEntries(search), ([key, value]) => (value === undefined ? [] : [[key, value]])),
	).toString()
	const path = `/${Arr.join(Arr.map(segments, encodeURIComponent), "/")}`
	return query === "" ? path : `${path}?${query}`
}

/**
 * How a call's results link to the org's dashboard. `McpToolExecutor` sets it for clients outside
 * Maple; unset, results carry no link (Maple's own chat draws cards that link).
 */
export class CurrentDashboardLinks extends Context.Reference<
	Effect.Effect<Pick<OrgLinks, "name" | "baseUrl">> | undefined
>("@maple/ai/mcp/CurrentDashboardLinks", { defaultValue: () => undefined }) {}

/** The doc with its page on the org's dashboard, when the caller gets links. */
export const withDashboardLink = Effect.fnUntraced(function* (tool: ToolDoc) {
	const links = yield* CurrentDashboardLinks
	if (tool.page === undefined || links === undefined) return tool
	const { name, baseUrl } = yield* links
	return { ...tool, link: { name, url: `${baseUrl}${tool.page}` } }
})
