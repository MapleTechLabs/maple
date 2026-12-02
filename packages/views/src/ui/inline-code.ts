import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { inlineCodeClassName, INLINE_CODE_TONE, INLINE_CODE_SIZE } from "./inline-code.helpers"
export { inlineCodeClassName, INLINE_CODE_TONE, INLINE_CODE_SIZE } from "./inline-code.helpers"

/** `InlineCode`: inline monospace for identifiers and commands inside prose. */
export const inlineCode = <Message>(
	h: HtmlBuilder<Message>,
	options: {
		readonly variant?: "chip" | "plain" | undefined
		/** `2xs` for ids in dense detail grids; otherwise it follows the surrounding text. */
		readonly size?: keyof typeof INLINE_CODE_SIZE | undefined
		readonly tone?: keyof typeof INLINE_CODE_TONE | undefined
		readonly className?: string | undefined
	},
	children: ReadonlyArray<Html | string>,
): Html =>
	h.code(
		[
			h.Class(
				inlineCodeClassName(
					options.variant ?? "chip",
					cn(
						INLINE_CODE_SIZE[options.size ?? "inherit"],
						INLINE_CODE_TONE[options.tone ?? "inherit"],
						options.className,
					),
				),
			),
			h.DataAttribute("slot", "inline-code"),
		],
		children,
	)
