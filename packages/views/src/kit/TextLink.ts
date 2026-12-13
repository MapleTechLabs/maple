// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "./Icon"
import { textLinkClass, type TextLinkSize, type TextLinkTone, type TextLinkWeight } from "./text-link.helpers"

// `TextLink` (Effect UI): an inline action that reads as a link, as `../ui/text-link`. With
// `href` it is an anchor; `TextLinkButton` is the button form, chain `.on("click", message)`.

export { textLinkClass, type TextLinkSize, type TextLinkTone, type TextLinkWeight } from "./text-link.helpers"

export type TextLinkLook = Readonly<{
	tone?: TextLinkTone | undefined
	size?: TextLinkSize | undefined
	/** Defaults to `medium` on `primary`, otherwise the surrounding weight; `semibold` for a name in a sentence. */
	weight?: TextLinkWeight | "semibold" | undefined
	isMono?: boolean | undefined
	className?: string | undefined
	/** A signal colour over the tone: `debug` for a link into trace data. */
	accent?: "debug" | undefined
	/** Underlined in the accent colour, for a link inside prose (a markdown note, a list cell). */
	isUnderlined?: boolean | undefined
	/** A compact target that fills on hover, as a matrix cell's mark: no underline, a sunken square. */
	isFilledOnHover?: boolean | undefined
	/** Turns primary on hover and press, for a name that leads a row (a service in a table). */
	isPrimaryOnHover?: boolean | undefined
}>

const FILLED_ON_HOVER = "rounded-sm hover:bg-surface-sunken active:bg-surface-sunken"

const UNDERLINED = "inline underline decoration-primary-a3 hover:decoration-primary active:decoration-primary"

const classOf = (options: TextLinkLook) =>
	textLinkClass(
		options.tone,
		options.isMono,
		cn(
			options.isUnderlined === true && UNDERLINED,
			options.className,
			options.isPrimaryOnHover === true && "hover:text-primary active:text-primary",
			options.isFilledOnHover === true && FILLED_ON_HOVER,
			options.accent === "debug" && "text-severity-debug",
			options.weight === "semibold" && "font-semibold",
		),
		{
			size: options.size,
			weight: options.weight === "semibold" ? undefined : options.weight,
		},
	)

export const TextLink = <M>(h: Html.H<M>, options: TextLinkLook & Readonly<{ href: string }>) =>
	h.a.attrs({ class: classOf(options), href: options.href })

export const TextLinkButton = <M>(
	h: Html.H<M>,
	options: TextLinkLook & Readonly<{ isDisabled?: boolean | undefined }> = {},
) => h.button.attrs({ type: "button", class: classOf(options) }).disabled(options.isDisabled ?? false)

/** Keep the outbound icon on the last word. A bare URL can wrap. */
export const ExternalLink = <M>(h: Html.H<M>, href: string, text: string) =>
	TextLink(h, {
		href,
		tone: "inherit",
		isUnderlined: true,
		className: text !== href ? "whitespace-nowrap" : undefined,
	})
		.attrs({
			rel: "noreferrer",
			target: "_blank",
		})
		.children(
			text,
			h.span
				.class("whitespace-nowrap")
				.children(
					"⁠",
					Icon(h, "ExternalLinkIcon", { size: 12, className: "ml-1 inline align-[-1px]" }),
				),
		)
