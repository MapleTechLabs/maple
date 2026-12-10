// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { McpPage, McpPageProps } from "./McpPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const mcpPageSpec: NativePageSpec<"Mcp", typeof McpPageProps.Type> = {
	routes: ["Mcp"],
	propsSchema: McpPageProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: [{ label: "MCP" }],
}

/** `/mcp`: one instance per org. */
export const page = defineNativePage("McpPage", McpPage, mcpPageSpec)
