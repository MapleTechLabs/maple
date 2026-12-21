import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { inputGroupAddonVariants, inputGroupStyles, inputGroupTextStyles } from "./input-group.styles"
import { Button, type ButtonOptions } from "./Button"
import { Textarea, type TextareaOptions } from "./Textarea"
import { Input, type InputOptions } from "./Input"
// `InputGroup` (Effect UI): one bordered control holding addons and an unstyled input, as
// `../ui/input-group` draws it.

export type InputGroupAlign = "inline-start" | "inline-end" | "block-start" | "block-end"

export const InputGroup = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.div.attrs({
		class: cn(inputGroupStyles, options.className),
		"data-slot": "input-group",
		role: "group",
	})

/** An addon: decorative text or icons, or a button. */
export const InputGroupAddon = <M>(
	h: Html.H<M>,
	options: Readonly<{
		align?: InputGroupAlign | undefined
		className?: string | undefined
		/** Set only for a non-interactive addon so pressing it focuses the input. */
		inputId?: string | undefined
	}> = {},
) => {
	const align = options.align ?? "inline-start"
	const addon = options.inputId === undefined ? h.div : h.label.attr("for", options.inputId)
	return addon.attrs({
		class: cn(inputGroupAddonVariants({ align }), options.className),
		"data-align": align,
		"data-slot": "input-group-addon",
	})
}

export const InputGroupText = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.span.class(cn(inputGroupTextStyles, options.className))

/** A ghost `xs` Button by default. */
export const InputGroupButton = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: ButtonOptions,
	children: C,
) =>
	Button(
		h,
		{
			...options,
			size: options.size ?? "xs",
			variant: options.variant ?? "ghost",
			slot: "input-group-button",
		},
		children,
	)

/** An unstyled Input; the builder is the `<input>`. */
export const InputGroupInput = <M>(h: Html.H<M>, options: InputOptions) =>
	Input(h, {
		...options,
		isUnstyled: true,
		// A value wider than the middle segment ends in an ellipsis instead of a clipped glyph.
		controlClassName: cn("text-ellipsis", options.controlClassName),
	})

/** The group draws the border and focus ring around the textarea and its addons. */
export const InputGroupTextarea = <M>(h: Html.H<M>, options: TextareaOptions) =>
	Textarea(h, { ...options, isUnstyled: true })
