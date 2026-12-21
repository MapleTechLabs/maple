import { Separator, SubtleSeparator } from "@maple/views/kit/Display"
import { choice, type Example } from "../model"

export const controls = { Line: ["default", "subtle"] } as const

export const example: Example = (h, model) => {
	const Divider = choice(model, controls, "Line") === "subtle" ? SubtleSeparator : Separator
	return h.div
		.class("grid gap-3 max-w-xs w-full text-sm")
		.children(
			"Checkout",
			Divider(h, "horizontal"),
			h.div
				.class("flex items-center gap-3 h-5 text-muted-foreground")
				.children("8 spans", Divider(h, "vertical"), "203 ms"),
		)
}
