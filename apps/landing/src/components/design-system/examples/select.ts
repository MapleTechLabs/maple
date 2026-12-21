import { SelectControl, selectOption, selectGroup, selectControlId } from "@maple/views/kit/SelectControl"
import { Icon } from "@maple/views/kit/Icon"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Size: ["default", "sm", "lg"],
	State: ["selected", "empty", "invalid", "disabled"],
	Options: ["list", "grouped"],
	Icons: ["show", "hide"],
} as const

export const example: Example = (h, model) => {
	const state = choice(model, controls, "State")
	const selection = `environment-${state}`
	const value = model.settings[selection] ?? (state === "empty" || state === "invalid" ? "" : "prod")
	const isInvalid = state === "invalid" && value === ""
	return h.div.class("grid gap-2 text-ui").children(
		h.label.attr("for", selectControlId("env")).children("Environment"),
		SelectControl(h, {
			id: "env",
			size: choice(model, controls, "Size"),
			isDisabled: state === "disabled",
			isInvalid,
			describedBy: isInvalid ? "env-error" : undefined,
			placeholder: "Choose one",
			value,
			className: "w-48",
			optionIcon:
				choice(model, controls, "Icons") === "show"
					? (id) =>
							Icon(
								h,
								id === "prod" ? "ServerIcon" : id === "stage" ? "LayersIcon" : "LaptopIcon",
								{ className: "size-4 text-muted-foreground" },
							)
					: undefined,
			entries:
				choice(model, controls, "Options") === "grouped"
					? [
							selectGroup("Live", [{ value: "prod", label: "Production" }]),
							selectGroup("Testing", [
								{ value: "stage", label: "Staging" },
								{ value: "dev", label: "Development" },
							]),
						]
					: [
							selectOption("prod", "Production"),
							selectOption("stage", "Staging"),
							selectOption("dev", "Development"),
						],
			onChange: (value) => Msg.Pick({ name: selection, value }),
		}),
		isInvalid && h.span.id("env-error").class("text-destructive").children("Select an environment."),
	)
}
