// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { VISUALLY_HIDDEN_STYLE } from "../ui/choice.helpers"
import { styleText } from "./style-text"

// The parts Base UI draws the same way beside a checkbox, radio, switch or select (Effect UI),
// as `../ui/choice` draws them.

export { labelIdOf, VISUALLY_HIDDEN_STYLE } from "../ui/choice.helpers"

/** Space presses a checkbox, radio or switch: the message for a `keydown` handler, else `undefined`. */
export const spaceKey = <M>(key: string, message: M): M | undefined => (key === " " ? message : undefined)

export type HiddenInputOptions<M> = Readonly<{
	id: string
	type?: "checkbox" | "radio" | undefined
	value?: string | undefined
	isChecked?: boolean | undefined
	isDisabled?: boolean | undefined
	/** A wrapping label's click lands here; the custom control prevents its own. */
	onActivate?: M | undefined
}>

/** The visually hidden native input Base UI renders after a checkbox, radio, switch or select. */
export const HiddenInput = <M>(h: Html.H<M>, options: HiddenInputOptions<M>) => {
	const input = h.input
		.attrs({
			"aria-hidden": "true",
			id: options.id,
			style: styleText(VISUALLY_HIDDEN_STYLE),
			tabindex: "-1",
			type: options.type,
		})
		.disabled(options.isDisabled === true)
	const checked = options.type === undefined ? input : input.checked(options.isChecked === true)
	const valued = options.value === undefined ? checked : checked.value(options.value)
	return options.onActivate === undefined ? valued : valued.on("click", options.onActivate)
}
