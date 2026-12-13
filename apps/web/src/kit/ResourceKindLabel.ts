// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Typography } from "@maple/views/kit/Typography"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr } from "effect"
import type { ResourceKind } from "./deployment-resources"

/** Show a service's provider icon, runtime name and any additional resource types. */
export const ResourceKindLabel = <M>(
	h: Html.H<M>,
	kinds: readonly ResourceKind[],
	size: "xs" | "2xs" = "2xs",
) => {
	const first = kinds[0]
	if (!first) return null
	const title = Arr.join(
		Arr.map(kinds, (k) => k.label),
		", ",
	)
	return HStack(h, { inline: true, gap: "1", align: "center", className: "max-w-full align-middle" })
		.attr("title", title)
		.children(
			Icon(h, first.icon, { size: size === "xs" ? 14 : 12, className: "shrink-0" }),
			Typography(h, { size, tone: "muted", truncate: true }).children(first.label),
			kinds.length > 1
				? Typography(h, { size, tone: "muted" }).children("+" + Num.decrement(kinds.length))
				: null,
		)
}
