// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Marks the Dependencies page draws that `page/security/kit/parts` held for it. */
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Option, String as Str } from "effect"

/** `owner/name` with the owner muted, truncated, the full name on hover. */
export const RepositoryName = <M>(h: Html.H<M>, fullName: string, className?: string) => {
	const name = Option.match(Str.indexOf("/")(fullName), {
		onNone: () => 0,
		onSome: (slash) => Num.increment(slash),
	})
	return h.span
		.class(cn("truncate", className))
		.attr("title", fullName)
		.children(
			Typography(h, { tone: "muted" }).children(Str.slice(0, name)(fullName)),
			Str.slice(name)(fullName),
		)
}
