// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	textareaControlChromeStyles,
	textareaControlLayoutStyles,
	textareaLgStyles,
	textareaSmStyles,
	textareaStyles,
} from "../ui/textarea.styles"

// `Textarea` (Effect UI): a multi-line text input in the kit's input frame, as `../ui/textarea`.
// As in the original, `className` styles the `textarea-control` wrapper and `controlClassName` the
// textarea. The builder that comes back is the `<textarea>`: `.value(text).on("input", ...)`.

export type TextareaOptions = Readonly<{
	/** Base UI's `useId` on the field control. */
	id: string
	size?: "sm" | "default" | "lg" | undefined
	className?: string | undefined
	controlClassName?: string | undefined
	isUnstyled?: boolean | undefined
	isDisabled?: boolean | undefined
}>

export const Textarea = <M>(h: Html.H<M>, options: TextareaOptions) => {
	const size = options.size ?? "default"
	const isDisabled = options.isDisabled ?? false
	return h.textarea
		.attrs({
			id: options.id,
			class: cn(
				textareaStyles,
				size === "sm" && textareaSmStyles,
				size === "lg" && textareaLgStyles,
				options.controlClassName,
			),
			"data-slot": "textarea",
			"data-disabled": isDisabled ? "" : undefined,
		})
		.disabled(isDisabled)
		.forward((control) =>
			h.span
				.attrs({
					class: cn(
						textareaControlLayoutStyles,
						!(options.isUnstyled ?? false) && textareaControlChromeStyles,
						options.className,
					),
					"data-size": size,
					"data-slot": "textarea-control",
				})
				.children(control),
		)
}
