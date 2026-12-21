import { Kbd, KbdGroup } from "@maple/views/kit/Display"
import { choice, type Example } from "../model"

export const controls = { Keys: ["shortcut", "single"] } as const

export const example: Example = (h, model) => {
	const row = h.div.class("flex flex-wrap justify-center items-center gap-2 text-sm")
	if (choice(model, controls, "Keys") === "single") return row.children("Dismiss", Kbd(h).children("Esc"))
	return row.children(
		h.span.class("max-sm:w-full text-center").children("Open search"),
		KbdGroup(h).children(Kbd(h).children("Cmd"), Kbd(h).children("K")),
		"or",
		KbdGroup(h).children(Kbd(h).children("Ctrl"), Kbd(h).children("K")),
	)
}
