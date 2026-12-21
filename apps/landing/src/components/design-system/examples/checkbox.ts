import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { Label } from "@maple/views/kit/Label"
import { choice, Msg, type Example } from "../model"

export const controls = { State: ["enabled", "disabled"] } as const

export const example: Example = (h, model) => {
	const isDisabled = choice(model, controls, "State") === "disabled"
	const open = !model.checked
	const resolved = model.value === "yes"
	const all = open && resolved
	return h.div.class("grid gap-4 pointer-coarse:gap-0").children(
		Label(h, { className: "pointer-coarse:min-h-11" })
			.id(labelId("all-alerts"))
			.children(
				...Checkbox(h, {
					id: "all-box",
					inputId: "all-alerts",
					isDisabled,
					isChecked: all,
					isIndeterminate: open !== resolved,
					onToggle: Msg.SetAll({ selected: !all }),
				}),
				"All alerts",
			),
		Label(h, { className: "ps-5 pointer-coarse:min-h-11" })
			.id(labelId("open"))
			.children(
				...Checkbox(h, {
					id: "open-box",
					inputId: "open",
					isDisabled,
					isChecked: open,
					onToggle: Msg.Toggle(),
				}),
				"Open alerts",
			),
		Label(h, { className: "ps-5 pointer-coarse:min-h-11" })
			.id(labelId("resolved"))
			.children(
				...Checkbox(h, {
					id: "resolved-box",
					inputId: "resolved",
					isDisabled,
					isChecked: resolved,
					onToggle: Msg.Change({ value: resolved ? "" : "yes" }),
				}),
				"Resolved alerts",
			),
	)
}
