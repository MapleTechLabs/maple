// @effect-diagnostics experimentalApiUsage:off
import { Schema, Number as Num } from "effect"
import { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { buttonVariants } from "@maple/views/kit/button.styles"
import { controls as buttonControls } from "./examples/button"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { focusRadio } from "@maple/views/kit/RadioGroup"
import { makeIsland } from "../../effect-island/island"
import { Msg, State, choice, type Controls, type Example } from "./model"

// Use the same variant classes as the preview, without nesting buttons in an option.
function buttonSample<M>(h: Html.H<M>, value: string, slug: string) {
	const variant = buttonControls.Variant.find((name) => name === value)
	if (!variant) return undefined
	const icon =
		slug === "icon-button"
			? "StarIcon"
			: variant.startsWith("destructive")
				? "TrashIcon"
				: "FloppyDiskIcon"
	return h.span
		.attrs({
			"aria-hidden": "true",
			class: cn(buttonVariants({ variant, size: "2xs" }), "pointer-events-none w-5 p-0 after:hidden"),
		})
		.children(Icon(h, icon, { className: "size-3" }))
}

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
						const samples =
							name === "Variant" &&
							(h.props.slug === "button" || h.props.slug === "icon-button")
						const longest = values.reduce((width, value) => Num.max(width, value.length), 0)
						return h.div
							.class("ds-picker")
							.attrs({
								"data-samples": samples ? "" : undefined,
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
									optionIcon: samples
										? (value) => buttonSample(h, value, h.props.slug)
										: undefined,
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
