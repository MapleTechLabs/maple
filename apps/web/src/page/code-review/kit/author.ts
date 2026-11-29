import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { avatarFallback } from "@maple/views/ui/display"
import { typography } from "@maple/views/ui/typography"
import { String as Str } from "effect"

/** A GitHub login's avatar, from GitHub's public `<login>.png` redirect; the initial while it loads. */
export const authorAvatar = <M>(h: HtmlBuilder<M>, login: string, className?: string): Html =>
	avatarFallback(
		h,
		{
			size: "xs",
			className: cn("size-[18px]", className),
			imageUrl: `https://github.com/${encodeURIComponent(login)}.png?size=64`,
		},
		Str.toUpperCase(Str.slice(0, 1)(login)),
	)

/**
 * Avatar and login on one line, the way an author is shown everywhere in Code Review. `wrap` breaks
 * a long login instead of truncating it, for cards the pointer passes through (no title to hover).
 */
export const authorLabel = <M>(h: HtmlBuilder<M>, login: string, className?: string, wrap = false): Html =>
	h.span(
		[h.Class(cn("inline-flex min-w-0 items-center gap-1.5", className))],
		[
			authorAvatar(h, login),
			typography(
				h,
				{
					truncate: !wrap,
					className: wrap ? "wrap-anywhere" : undefined,
					attributes: [h.Title(login)],
				},
				[login],
			),
		],
	)
