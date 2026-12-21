import { InlineCode } from "@maple/views/kit/InlineCode"
import { choice, type Example } from "../model"

export const controls = {
	Variant: ["chip", "plain"],
	Size: ["inherit", "3xs", "2xs", "xs"],
	Tone: ["inherit", "foreground", "muted", "primary", "parent"],
	Surface: ["default", "strong", "strong-on-press"],
} as const

export const example: Example = (h, model) => {
	const surface = choice(model, controls, "Surface")
	return h.p.class("text-sm text-center text-balance leading-relaxed").children(
		"Set ",
		InlineCode(h, {
			variant: choice(model, controls, "Variant"),
			size: choice(model, controls, "Size"),
			tone: choice(model, controls, "Tone"),
			surface: surface === "default" ? undefined : surface,
		}).children("service.name"),
		" to ",
		InlineCode(h, { variant: "plain", className: "whitespace-nowrap" }).children("checkout-api"),
		".",
	)
}
