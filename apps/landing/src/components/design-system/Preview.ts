// @effect-diagnostics experimentalApiUsage:off
import { Schema, Number as Num } from "effect"
import { Html } from "effect/ui/html"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { focusRadio } from "@maple/views/kit/RadioGroup"
import { makeIsland } from "../../effect-island/island"
import { Msg, State, choice, type Controls, type Example } from "./model"

const examples = import.meta.glob<{ example: Example; controls: Controls }>("./examples/*.ts", {
	eager: true,
})
export const exampleFor = (slug: string) => examples[`./examples/${slug}.ts`]
const Props = Schema.Struct({ slug: Schema.String })
const component = Html.component({
	name: "DesignSystemPreview",
	props: Props,
	model: State,
	message: Msg,
}).make({
	init: () => ({ checked: false, value: "", settings: {} }),
	update: {
		Pick: ($, { name, value }) => $.evolve({ settings: { ...$.model.settings, [name]: value } }),
		Toggle: ($) => $.evolve({ checked: !$.model.checked }),
		SetChecked: ($, { checked }) => $.evolve({ checked }),
		SetAll: ($, { selected }) => $.evolve({ checked: !selected, value: selected ? "yes" : "" }),
		Change: ($, { value }) => $.evolve({ value }),
		Move: ($, { value, id }) => $.evolve({ value }).run(focusRadio(id, Msg.Focused())),
		Focused: ($) => $.model,
	},
	view: (h, model) => {
		const { example, controls } = exampleFor(h.props.slug)
		return h.div.children(
			h.div
				.class("ds-controls")
				.attrs({ role: "group", "aria-label": "Preview settings" })
				.children(
					Object.entries(controls).map(([name, values], index) => {
						const id = `ds-setting-${index}`
						const longest = values.reduce((width, value) => Num.max(width, value.length), 0)
						return h.div
							.class("ds-picker")
							.attrs({
								"data-wide": longest > 8 ? "" : undefined,
								style: `--ds-characters: ${longest}ch`,
							})
							.children(
								h.label.attr("for", selectControlId(id)).children(name),
								SelectControl(h, {
									id,
									value: choice(model, controls, name),
									entries: values.map((value) => selectOption(value, value)),
									alignItemWithTrigger: false,
									className: "w-full min-w-0 px-2.5",
									onChange: (value) => Msg.Pick({ name, value }),
								}),
							)
					}),
				),
			h.div.class("ds-example").children(example(h, model)),
		)
	},
})
export const Preview = makeIsland({ component, Props })
