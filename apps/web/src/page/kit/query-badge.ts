import { queryBadgeColor } from "@maple/query-engine/query-builder"
import { cn } from "@maple/ui/lib/utils"
import { badgeVariants } from "@maple/views/ui/badge.styles"
import type { Html, HtmlBuilder } from "foldkit/html"

/** A query's letter chip (A, B, ...), solid in the query's series colour, as builders and widget editors draw it. */
export const queryBadge = <M>(h: HtmlBuilder<M>, index: number, name: string): Html =>
	h.span(
		[
			h.Class(
				badgeVariants({
					variant: "outline",
					mono: true,
					className: cn("shrink-0 border-0 text-2xs text-on-fill", queryBadgeColor(index)),
				}),
			),
			h.DataAttribute("slot", "badge"),
		],
		[name],
	)
