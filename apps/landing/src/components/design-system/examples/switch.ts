import { SwitchCard } from "@maple/views/kit/ControlCard"
import { Switch, labelId } from "@maple/views/kit/Switch"
import { Label } from "@maple/views/kit/Label"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Layout: ["card", "inline"],
	Size: ["default", "sm", "lg"],
	State: ["enabled", "disabled"],
} as const

export const example: Example = (h, model) => {
	const card = choice(model, controls, "Layout") === "card"
	const size = choice(model, controls, "Size")
	const disabled = choice(model, controls, "State") === "disabled"
	const options = [
		{
			inputId: "email",
			title: "Email notifications",
			description: "Send an email when an alert fires.",
			isChecked: !model.checked,
			isDisabled: disabled,
			onToggle: Msg.Toggle(),
		},
		{
			inputId: "digest",
			title: "Weekly summary",
			description: model.checked ? "Turn on email notifications first." : "Send a recap every Monday.",
			isChecked: !model.checked && model.value === "on",
			isDisabled: disabled || model.checked,
			onToggle: Msg.Change({ value: model.value === "on" ? "" : "on" }),
		},
	]
	return h.div.class(card ? "grid w-full max-w-sm gap-3" : "grid gap-5 pointer-coarse:gap-0").children(
		options.map(({ title, description, ...setting }) => {
			const control = { ...setting, id: `${setting.inputId}-switch`, size }
			return card
				? SwitchCard(h, { title, description, control, tone: "primary" })
				: Label(h, { className: "justify-between gap-6 pointer-coarse:min-h-11" })
						.id(labelId(control.inputId))
						.children(title, ...Switch(h, control))
		}),
	)
}
