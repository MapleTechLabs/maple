import { cn } from "@maple/ui/lib/utils"
import { eyebrowSizeStyles, eyebrowToneStyles, eyebrowVariants } from "./eyebrow.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import { icon } from "./icon"
import { type EyebrowBaseOptions, EYEBROW_HINT } from "./eyebrow.helpers"
export { eyebrowVariants, type EyebrowBaseOptions, EYEBROW_HINT } from "./eyebrow.helpers"

// `Eyebrow`: the small label over a group, column or stat, sentence case by default, or an
// uppercase `mono` machine tag.

export interface EyebrowOptions<Message> extends EyebrowBaseOptions {
	readonly attributes?: ReadonlyArray<Attribute<Message>>
}

/** Keeps a trailing "(hint)" out of an uppercase transform; for any uppercased label. */
export const withHint = <Message>(
	h: HtmlBuilder<Message>,
	child: Html | string,
): ReadonlyArray<Html | string> => {
	const match = typeof child === "string" ? EYEBROW_HINT.exec(child) : null
	return match === null
		? [child]
		: [match[1] ?? "", h.span([h.Class("normal-case tracking-normal")], [match[2] ?? ""])]
}

/** `Eyebrow`: the small muted label that titles a group. */
export const eyebrow = <Message>(
	h: HtmlBuilder<Message>,
	options: EyebrowOptions<Message>,
	rawChildren: ReadonlyArray<Html | string>,
): Html => {
	const label = Arr.flatMap(rawChildren, (child) => withHint(h, child))
	// With an icon the label is one flex item, so a "(hint)" keeps its own spacing.
	const children =
		options.icon === undefined
			? label
			: [icon(h, options.icon, { size: 12, className: "shrink-0" }), h.span([], label)]
	const isInline = options.as === undefined || options.as === "span"
	const attributes = [
		h.Class(
			cn(
				eyebrowVariants({ variant: options.variant }),
				options.tone === undefined ? undefined : eyebrowToneStyles[options.tone],
				eyebrowSizeStyles[options.size ?? "default"],
				options.icon !== undefined && (isInline ? "inline-flex" : "flex"),
				options.icon !== undefined && "items-center gap-1.5",
				options.className,
			),
		),
		h.DataAttribute("slot", "eyebrow"),
		...(options.attributes ?? []),
	]
	switch (options.as) {
		case "h2":
			return h.h2(attributes, children)
		case "h3":
			return h.h3(attributes, children)
		case "h4":
			return h.h4(attributes, children)
		case "h5":
			return h.h5(attributes, children)
		case "div":
			return h.div(attributes, children)
		case "p":
			return h.p(attributes, children)
		case "ul":
			return h.ul(attributes, children)
		default:
			return h.span(attributes, children)
	}
}
