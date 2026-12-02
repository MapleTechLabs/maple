import { Option } from "effect"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { VISUALLY_HIDDEN_STYLE } from "./choice.helpers"
export { labelIdOf, VISUALLY_HIDDEN_STYLE } from "./choice.helpers"

/** Space presses a checkbox, radio or switch (keydown, so the page does not scroll). */
export const toggleKey = <Message>(key: string, message: Message): Option.Option<Message> =>
	key === " " ? Option.some(message) : Option.none()

export type HiddenInputOptions<Message> = Readonly<{
	id: string
	type?: "checkbox" | "radio"
	value?: string
	isChecked?: boolean
	isDisabled?: boolean
	/** A wrapping label's click lands here; the custom control prevents its own. */
	onActivate?: Option.Option<Message>
	attributes?: ReadonlyArray<Attribute<Message>>
}>

/** The visually hidden native input Base UI renders after a checkbox, radio, switch or select. */
export const hiddenInput = <Message>(h: HtmlBuilder<Message>, options: HiddenInputOptions<Message>): Html =>
	h.input([
		h.AriaHidden(true),
		...(options.type === undefined ? [] : [h.Checked(options.isChecked === true)]),
		...(options.isDisabled === true ? [h.Disabled(true)] : []),
		h.Id(options.id),
		h.Style(VISUALLY_HIDDEN_STYLE),
		h.Tabindex(-1),
		...(options.type === undefined ? [] : [h.Type(options.type)]),
		...(options.value === undefined ? [] : [h.Value(options.value)]),
		...Option.match(options.onActivate ?? Option.none(), {
			onNone: () => [],
			onSome: (message) => [h.OnClick(message)],
		}),
		...(options.attributes ?? []),
	])
