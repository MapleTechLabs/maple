import { Input } from "@maple/views/kit/Input"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Size: ["default", "sm", "lg"],
	State: ["enabled", "disabled"],
	Type: ["text", "search"],
} as const

export const example: Example = (h, model) => {
	const size = choice(model, controls, "Size")
	const isDisabled = choice(model, controls, "State") === "disabled"
	const threshold = Number(model.value)
	const invalid = !Number.isInteger(threshold) || threshold < 1
	return h.div.class("w-full max-w-sm grid gap-5 text-ui").children(
		h.label.class("grid gap-2").children(
			"Service name",
			Input(h, {
				size,
				isDisabled,
				type: choice(model, controls, "Type"),
				id: "service",
			}).attr("placeholder", "checkout-api"),
		),
		h.div.class("grid gap-2").children(
			h.label.attr("for", "threshold").children("Threshold (ms)"),
			Input(h, {
				size,
				isDisabled,
				id: "threshold",
				type: "number",
			})
				.attrs({
					min: "1",
					step: "1",
					required: "",
					"aria-invalid": invalid && !isDisabled ? "true" : "false",
					"aria-describedby": "feedback",
				})
				.value(model.value)
				.on("input", ({ value }) => Msg.Change({ value })),
			h.span
				.id("feedback")
				.attr("aria-live", "polite")
				.class(invalid && !isDisabled ? "text-destructive" : "text-muted-foreground")
				.children(invalid ? "Enter a whole number above zero." : "Threshold is valid."),
		),
	)
}
