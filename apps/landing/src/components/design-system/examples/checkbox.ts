import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { CheckboxCard } from "@maple/views/kit/ControlCard"
import { Label } from "@maple/views/kit/Label"
import { choice, Msg, type Example } from "../model"

export const controls = { Layout: ["inline", "card"], State: ["enabled", "disabled"] } as const

export const example: Example = (h, model) => {
	const card = choice(model, controls, "Layout") === "card"
	const isDisabled = choice(model, controls, "State") === "disabled"
	const open = !model.checked
	const resolved = model.value === "yes"
	const all = open && resolved
	const groups = [
		{ inputId: "open", name: "Open alerts", isChecked: open, onToggle: Msg.Toggle() },
		{
			inputId: "resolved",
			name: "Resolved alerts",
			isChecked: resolved,
			onToggle: Msg.Change({ value: resolved ? "" : "yes" }),
		},
	]
	return h.div.class(card ? "grid w-full max-w-sm gap-3" : "grid gap-4 pointer-coarse:gap-0").children(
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
		groups.map(({ name, ...item }) => {
			const checkbox = { ...item, id: `${item.inputId}-box`, isDisabled }
			return card
				? CheckboxCard(h, { checkbox, tone: "primary" }, [
						h.span.class("font-medium leading-5").children(name),
					])
				: Label(h, { className: "ps-5 pointer-coarse:min-h-11" })
						.id(labelId(item.inputId))
						.children(...Checkbox(h, checkbox), name)
		}),
	)
}
