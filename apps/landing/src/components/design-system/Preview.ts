// @effect-diagnostics experimentalApiUsage:off
import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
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
					Object.entries(controls).map(([name, values]) =>
						h.label
							.attr("data-wide", values.some((value) => value.length > 10) ? "" : undefined)
							.children(
								name,
								h.select
									.value(choice(model, controls, name))
									.on("change", ({ value }) => Msg.Pick({ name, value }))
									.children(
										values.map((value) => h.option.attr("value", value).children(value)),
									),
								Icon(h, "ChevronDownIcon", { size: 14 }),
							),
					),
				),
			h.div.class("ds-example").children(example(h, model)),
		)
	},
})
export const Preview = makeIsland({ component, Props })
