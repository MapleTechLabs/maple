import { cn } from "@maple/ui/lib/utils"
import { String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"

export * from "../../native/model/kit/commit-card"

/** The author's avatar, or their initials. TODO(avatar-error): a broken URL does not fall back to initials. */
export const commitAvatar = <M>(
	h: HtmlBuilder<M>,
	url: string | null,
	name: string,
	isCompact = true,
): Html => {
	const size = isCompact ? "size-5" : "size-7"
	return url === null
		? h.div(
				[
					h.Class(
						cn(
							size,
							"flex shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium uppercase text-muted-foreground",
						),
					),
				],
				[Str.slice(0, 2)(name)],
			)
		: h.img([
				h.Src(url),
				h.Alt(""),
				h.Class(cn(size, "shrink-0 rounded-full ring-1 ring-foreground/10")),
				h.Attribute("loading", "lazy"),
				h.Attribute("referrerpolicy", "no-referrer"),
			])
}
