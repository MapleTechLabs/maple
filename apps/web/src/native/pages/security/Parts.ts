// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Marks and states the Security Center's pages share (Effect UI), as `page/security/kit/parts`. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"

/** A still loading block: the skeleton's surface without its sweep. */
export const Placeholder = <M>(h: Html.H<M>, className: string) =>
	h.div.attrs({ "aria-hidden": "true", class: cn("rounded-sm bg-muted", className) })

export const PlaceholderRows = <M>(h: Html.H<M>, rows: number, className = "h-10") =>
	VStack(h, { gap: "2", className: "p-4" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(Arr.makeBy(rows, () => Placeholder(h, cn("w-full", className))))
