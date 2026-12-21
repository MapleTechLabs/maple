import { Spinner } from "@maple/views/kit/Spinner"
import { choice, type Example } from "../model"

export const controls = { Size: ["18", "14", "24", "32"], Label: ["visible", "hidden"] } as const

export const example: Example = (h, model) => {
	const size = Number(choice(model, controls, "Size"))
	const standalone = choice(model, controls, "Label") === "hidden"
	const spinner = Spinner(h, "text-primary motion-reduce:animate-none", size, standalone)
	return standalone
		? spinner
		: h.div
				.class("inline-flex gap-2 items-center text-ui")
				.attr("role", "status")
				.children(spinner, "Refreshing metrics…")
}
