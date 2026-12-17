// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { EYEBROW_HINT, type EyebrowBaseOptions } from "./eyebrow.helpers"
import { eyebrowSizeStyles, eyebrowToneStyles, eyebrowVariants } from "./eyebrow.styles"
import { Icon } from "./Icon"

// `Eyebrow` (Effect UI): the small label that titles a group, as `../ui/eyebrow` draws it.

export type EyebrowOptions = EyebrowBaseOptions

/** Keeps a trailing "(hint)" out of an uppercase transform; for any uppercased label. */
export const WithHint = <M>(
	h: Html.H<M>,
	child: View.Content<M> | string,
): ReadonlyArray<View.Content<M> | string> => {
	const match = typeof child === "string" ? EYEBROW_HINT.exec(child) : null
	return match === null
		? [child]
		: [match[1] ?? "", h.span.class("normal-case tracking-normal").children(match[2] ?? "")]
}

const element = <M>(h: Html.H<M>, as: EyebrowOptions["as"]) => {
	switch (as) {
		case "h2":
			return h.h2
		case "h3":
			return h.h3
		case "h4":
			return h.h4
		case "h5":
			return h.h5
		case "div":
			return h.div
		case "p":
			return h.p
		case "ul":
			return h.ul
		default:
			return h.span
	}
}

/** `Eyebrow`: the label with its hint kept out of the uppercase; the builder comes back with its children. */
export const Eyebrow = <M>(
	h: Html.H<M>,
	options: EyebrowOptions,
	children: ReadonlyArray<View.Content<M> | string>,
) => {
	const label = Arr.flatMap(children, (child) => WithHint(h, child))
	const isInline = options.as === undefined || options.as === "span"
	return element(h, options.as)
		.attrs({
			class: cn(
				eyebrowVariants({ variant: options.variant }),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(options.tone), (tone) => eyebrowToneStyles[tone]),
				),
				eyebrowSizeStyles[options.size ?? "default"],
				options.icon !== undefined && (isInline ? "inline-flex" : "flex"),
				options.icon !== undefined && "items-center gap-1.5",
				options.className,
				options.leading === "tight" && "leading-tight",
				options.leading === "3.5" && "leading-3.5",
				options.leading === "4" && "leading-4",
				options.tracking === "overline" && "tracking-overline",
			),
			"data-slot": "eyebrow",
		})
		.children(
			options.icon === undefined
				? label
				: [Icon(h, options.icon, { size: 12, className: "shrink-0" }), h.span.children(label)],
		)
}
