// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { eyebrowVariants } from "../../ui/eyebrow.styles"
import { Button } from "../Button"
import { Badge } from "../Display"
import { Icon } from "../Icon"

// Replaces a rail's Namespace section while the org-global pin is on (Effect UI), as
// `../../ui/filters/pinned-namespace-notice`. `onClear` should end in the page's namespace-pin request.

export const PinnedNamespaceNotice = <M>(h: Html.H<M>, namespace: string, onClear?: M) => {
	const clear = Button(
		h,
		{
			variant: "link",
			size: "xs",
			className:
				"h-auto p-0 text-2xs normal-case tracking-normal text-muted-foreground hover:text-foreground active:text-foreground sm:text-2xs",
		},
		["Clear"],
	)
	return h.div.children(
		h.div
			.class(
				cn(
					"flex w-full items-center justify-between gap-2 py-2 text-muted-foreground",
					eyebrowVariants({ variant: "label" }),
				),
			)
			.children(
				h.span.class("truncate").children("Namespace"),
				onClear === undefined ? clear : clear.on("click", onClear),
			),
		h.div
			.class("flex items-center gap-2 py-1 text-sm")
			.children(
				Icon(h, "LayersIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
				h.span.class("truncate").children(namespace),
				Badge(h, { variant: "tag", className: "ml-auto" })
					.attr("title", "Pinned for the whole app in the org menu")
					.children("Pinned"),
			),
	)
}
