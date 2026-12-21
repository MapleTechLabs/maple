import { InputGroup, InputGroupAddon, InputGroupInput } from "@maple/views/kit/InputGroup"
import { Spinner } from "@maple/views/kit/Spinner"
import { Msg, choice, type Example } from "../model"

export const controls = { Size: ["18", "14", "24", "32"], Label: ["visible", "hidden", "input"] } as const

export const example: Example = (h, model) => {
	const size = Number(choice(model, controls, "Size"))
	const label = choice(model, controls, "Label")
	if (label === "input")
		return InputGroup(h, { className: "max-w-xs" }).children(
			InputGroupInput(h, { id: "service-filter", type: "search" })
				.attrs({ "aria-label": "Search services", placeholder: "Search services…" })
				.value(model.value)
				.on("input", ({ value }) => Msg.Change({ value })),
			InputGroupAddon(h, { align: "inline-end" }).children(
				Spinner(h, "text-muted-foreground", size, true),
			),
		)
	const standalone = label === "hidden"
	const spinner = Spinner(h, "text-primary", size, standalone)
	return standalone
		? spinner
		: h.div
				.class("inline-flex gap-2 items-center text-ui")
				.attr("role", "status")
				.children(spinner, "Refreshing metrics…")
}
