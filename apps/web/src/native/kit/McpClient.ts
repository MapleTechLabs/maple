// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { McpClientKind } from "@maple/domain/mcp-clients"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { clientMarkOf } from "../pages/mcp/view-data"

// An MCP client's mark and kind tag (Effect UI), ported from the Foldkit `page/mcp/view-kit` (now deleted)'s `clientIcon` and `kindTag`.

/** The client's mark, decorative beside its name: the Maple mark's own `role="img"` label is dropped. */
export const McpClientIcon = <M>(h: Html.H<M>, name: string, size = 14) => {
	const mark = clientMarkOf(name)
	return Icon(h, mark.icon, {
		size,
		className: cn("shrink-0", mark.className),
		removedAttributes: ["role", "aria-label", "aria-hidden"],
	}).attr("aria-hidden", "true")
}

/** The client's kind as a quiet uppercase tag; unknown clients carry none. */
export const McpKindTag = <M>(h: Html.H<M>, kind: McpClientKind) =>
	kind === "unknown" ? null : Eyebrow(h, { variant: "mono", as: "span" }, [kind])
