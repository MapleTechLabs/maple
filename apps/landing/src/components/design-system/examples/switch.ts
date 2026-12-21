import { Switch, labelId } from "@maple/views/kit/Switch"
import { Label } from "@maple/views/kit/Label"
import { choice, Msg, type Example } from "../model"

export const controls = { State: ["enabled", "disabled"] } as const

export const example: Example = (h, model) =>
	h.div.class("grid gap-5 pointer-coarse:gap-0").children(
		Label(h, { className: "justify-between gap-6 pointer-coarse:min-h-11" })
			.id(labelId("email"))
			.children(
				"Email notifications",
				...Switch(h, {
					isDisabled: choice(model, controls, "State") === "disabled",
					id: "email-switch",
					inputId: "email",
					isChecked: !model.checked,
					onToggle: Msg.Toggle(),
				}),
			),
		Label(h, { className: "justify-between gap-6 pointer-coarse:min-h-11" })
			.id(labelId("digest"))
			.children(
				"Weekly summary",
				...Switch(h, {
					id: "digest-switch",
					inputId: "digest",
					isChecked: !model.checked && model.value === "on",
					isDisabled: model.checked || choice(model, controls, "State") === "disabled",
					onToggle: Msg.Change({ value: model.value === "on" ? "" : "on" }),
				}),
			),
	)
