import type { Attribute, ChildAttribute, ClickOptions, Html, HtmlBuilder } from "foldkit/html"
import { textLinkClass, type TextLinkWeight, type TextLinkSize, type TextLinkTone } from "./text-link.helpers"
export { textLinkClass, type TextLinkWeight, type TextLinkSize, type TextLinkTone } from "./text-link.helpers"

export type TextLinkOptions<M> = Readonly<
	{
		tone?: TextLinkTone
		/** Type size; `inherit` follows the surrounding text, `ui` is the 13px chrome size. */
		size?: TextLinkSize
		/** Defaults to `medium` on `primary`, otherwise the surrounding weight. */
		weight?: TextLinkWeight
		/** Monospace, for links that sit among IDs and attribute values. */
		isMono?: boolean
		className?: string
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	} & (
		| { href: string; onClick?: never; isDisabled?: never }
		| {
				onClick: M
				isDisabled?: boolean
				/** `h.OnClick` options, for a link inside another click target (stop, prevent). */
				clickOptions?: ClickOptions
				href?: never
		  }
	)
>

export const textLink = <M>(
	h: HtmlBuilder<M>,
	options: TextLinkOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const className = h.Class(
		textLinkClass(options.tone, options.isMono, options.className, {
			size: options.size,
			weight: options.weight,
		}),
	)
	const extra = options.attributes ?? []
	if (options.href !== undefined) return h.a([className, h.Href(options.href), ...extra], children)
	return h.button(
		[
			h.Type("button"),
			className,
			h.OnClick(options.onClick, options.clickOptions),
			...((options.isDisabled ?? false) ? [h.Disabled(true)] : []),
			...extra,
		],
		children,
	)
}
