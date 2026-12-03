// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { INLINE_CODE_SIZE, INLINE_CODE_TONE, inlineCodeClassName } from "../ui/inline-code.helpers"

// `InlineCode` (Effect UI): inline monospace for identifiers inside prose, as `../ui/inline-code`.
// It returns the `<code>` builder: the caller adds the children.

export type InlineCodeOptions = Readonly<{
	variant?: "chip" | "plain" | undefined
	/** `2xs` for ids in dense detail grids; otherwise it follows the surrounding text. */
	size?: keyof typeof INLINE_CODE_SIZE | undefined
	tone?: keyof typeof INLINE_CODE_TONE | undefined
	/** Tight tracking, for a key prefix beside a name. */
	isTight?: boolean | undefined
	/** The strong surface behind the chip: always, or only under the pointer (a chip that links). */
	surface?: "strong" | "strong-on-press" | undefined
	className?: string | undefined
}>

export const InlineCode = <M>(h: Html.H<M>, options: InlineCodeOptions = {}) =>
	h.code.attrs({
		class: inlineCodeClassName(
			options.variant ?? "chip",
			cn(
				INLINE_CODE_SIZE[options.size ?? "inherit"],
				INLINE_CODE_TONE[options.tone ?? "inherit"],
				options.isTight === true && "tracking-tight",
				options.surface === "strong" && "bg-surface-strong",
				options.surface === "strong-on-press" && "hover:bg-surface-strong active:bg-surface-strong",
				options.className,
			),
		),
		"data-slot": "inline-code",
	})
