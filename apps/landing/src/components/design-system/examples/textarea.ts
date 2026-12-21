import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@maple/views/kit/InputGroup"
import { Textarea } from "@maple/views/kit/Textarea"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Size: ["default", "sm", "lg"],
	State: ["enabled", "disabled"],
	Counter: ["inside", "below"],
} as const

export const example: Example = (h, model) => {
	const inside = choice(model, controls, "Counter") === "inside"
	const field = inside ? InputGroupTextarea : Textarea
	const notes = field(h, {
		size: choice(model, controls, "Size"),
		isDisabled: choice(model, controls, "State") === "disabled",
		id: "notes",
	})
		.attrs({
			maxlength: "300",
			"aria-describedby": "notes-count",
			placeholder: "What changed before the alert fired?",
		})
		.value(model.value)
		.on("input", ({ value }) => Msg.Change({ value }))
	const counter = h.span
		.id("notes-count")
		.class("text-xs text-muted-foreground text-right tabular-nums ms-auto")
		.children(`${model.value.length} / 300`)
	return h.div
		.class("grid gap-2 w-full max-w-sm text-ui")
		.children(
			h.label.attr("for", "notes").children("Incident notes"),
			inside
				? InputGroup(h).children(notes, InputGroupAddon(h, { align: "block-end" }).children(counter))
				: [notes, counter],
		)
}
