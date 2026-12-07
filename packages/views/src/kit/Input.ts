// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type FieldState, inputControlClassName, type InputSize } from "../ui/input.helpers"
import { inputControlChromeStyles, inputControlLayoutStyles } from "../ui/input.styles"

// `Input` (Effect UI): the single-line text input in the `input-control` span, as `../ui/input`
// draws it. The builder that comes back is the `<input>` (the span is drawn around it), so the
// caller controls it: `Input(h, { id }).value(model.name).on("input", ({ value }) => Changed({ value }))`.

export { type FieldState, inputControlClassName, type InputSize } from "../ui/input.helpers"

/** Base UI's field state as `data-*` attributes, for `.attrs(...)`. */
export const fieldStateAttrs = (
	state: FieldState | undefined,
): Readonly<Record<string, string | undefined>> => ({
	"data-dirty": state?.isDirty === true ? "" : undefined,
	"data-filled": state?.isFilled === true ? "" : undefined,
	"data-focused": state?.isFocused === true ? "" : undefined,
	"data-invalid": state?.isInvalid === true ? "" : undefined,
	"data-touched": state?.isTouched === true ? "" : undefined,
})

export type InputOptions = Readonly<{
	/** Base UI's `useId` (`base-ui-_r_N_`), or the field control id. */
	id: string
	size?: InputSize | undefined
	type?: string | undefined
	/** Lands on the `input-control` span. */
	className?: string | undefined
	controlClassName?: string | undefined
	isUnstyled?: boolean | undefined
	isDisabled?: boolean | undefined
	/** Set by a surrounding Field; mirrored as data attributes on the input. */
	fieldState?: FieldState | undefined
}>

export const Input = <M>(h: Html.H<M>, options: InputOptions) => {
	const size = options.size ?? "default"
	const isDisabled = options.isDisabled ?? false
	return h.input
		.attrs({
			id: options.id,
			"data-slot": "input",
			type: options.type,
			class: inputControlClassName(size, options.type, options.controlClassName),
			"data-disabled": isDisabled ? "" : undefined,
			"aria-invalid": options.fieldState?.isInvalid === true ? "true" : undefined,
			...fieldStateAttrs(options.fieldState),
		})
		.disabled(isDisabled)
		.forward((control) =>
			h.span
				.attrs({
					class: cn(
						inputControlLayoutStyles,
						!(options.isUnstyled ?? false) && inputControlChromeStyles,
						options.className,
					),
					"data-size": size,
					"data-slot": "input-control",
				})
				.children(control),
		)
}
