import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Size: ["default", "sm", "lg"],
	State: ["enabled", "disabled"],
	Type: ["text", "search"],
	Addons: ["show", "hide"],
} as const

export const example: Example = (h, model) => {
	const size = choice(model, controls, "Size")
	const isDisabled = choice(model, controls, "State") === "disabled"
	const type = choice(model, controls, "Type")
	const grouped = choice(model, controls, "Addons") === "show"
	const control = grouped ? InputGroupInput : Input
	const threshold = Number(model.value)
	const invalid = !Number.isInteger(threshold) || threshold < 1
	const service = control(h, { size, isDisabled, type, id: "service" })
		.attr("placeholder", "checkout-api")
		.value(model.settings.service ?? "")
		.on("input", ({ value }) => Msg.Pick({ name: "service", value }))
	const duration = control(h, { size, isDisabled, id: "threshold", type: "number" })
		.attrs({
			min: "1",
			step: "1",
			required: "",
			"aria-invalid": invalid && !isDisabled ? "true" : "false",
			"aria-describedby": "feedback",
		})
		.value(model.value)
		.on("input", ({ value }) => Msg.Change({ value }))
	return h.div.class("w-full max-w-sm grid gap-5 text-ui").children(
		h.div.class("grid gap-2").children(
			h.label.attr("for", "service").children("Service name"),
			grouped
				? InputGroup(h).children(
						service,
						InputGroupAddon(h, { inputId: "service" })
							.attr("aria-hidden", "true")
							.children(Icon(h, type === "search" ? "MagnifierIcon" : "ServerIcon")),
					)
				: service,
		),
		h.div.class("grid gap-2").children(
			h.label
				.attr("for", "threshold")
				.children("Threshold", h.span.class(grouped ? "sr-only" : "").children(" (ms)")),
			grouped
				? InputGroup(h).children(
						duration,
						InputGroupAddon(h, { inputId: "threshold", align: "inline-end" })
							.attr("aria-hidden", "true")
							.children(InputGroupText(h).children("ms")),
					)
				: duration,
			h.span
				.id("feedback")
				.attr("aria-live", "polite")
				.class(invalid && !isDisabled ? "text-destructive" : "text-muted-foreground")
				.children(invalid ? "Enter a whole number above zero." : "Threshold is valid."),
		),
	)
}
