import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { AvatarFallback } from "@maple/views/kit/Display"
import { PersonAvatar, PersonAvatarStack, PersonLabel } from "@maple/views/kit/PersonAvatar"
import { choice, type Example } from "../model"

export const controls = {
	Corners: ["round", "square"],
	"Stack limit": ["3", "2", "1"],
	Fill: ["background", "muted", "none"],
	"Initials size": ["default", "xs", "sm", "lg"],
} as const

const people = [
	{ name: "Alex Reed", size: "xs" },
	{ name: "Dee Lee", size: "sm" },
	{ name: "Sam Li", size: "md" },
] as const

export const example: Example = (h, model) =>
	h.div.class("grid gap-6 text-ui").children(
		h.div.class("flex items-center gap-3").children(
			AvatarFallback(
				h,
				{
					corners: choice(model, controls, "Corners"),
					fill: choice(model, controls, "Fill"),
					size: choice(model, controls, "Initials size"),
					className: "border",
					fallbackClassName: "bg-transparent",
				},
				"ML",
			).attr("aria-hidden", "true"),
			"Maple Labs",
		),
		h.div.class("flex items-center gap-4").children(
			people.map(({ name, size }) =>
				PersonAvatar(h, { name, size }).attrs({
					role: "img",
					"aria-label": name,
				}),
			),
		),
		PersonLabel(h, { name: "Morgan Lane", detail: "On call", size: "md" }),
		PersonAvatarStack(h, {
			people,
			max: Number(choice(model, controls, "Stack limit")),
			total: 5,
			label: "Responders",
		}),
		AppTooltip(h, {}),
	)
