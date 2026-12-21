import { IconButton } from "@maple/views/kit/IconButton"
import { Icon } from "@maple/views/kit/Icon"
import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Variant: [
		"ghost",
		"default",
		"secondary",
		"outline",
		"ghost-muted",
		"destructive",
		"destructive-outline",
		"destructive-ghost",
		"link",
	],
	Size: ["icon-sm", "icon-2xs", "icon-xs", "icon", "icon-lg", "icon-xl"],
	Shape: ["default", "pill"],
	State: ["enabled", "disabled"],
} as const

export const example: Example = (h, model) => {
	const variant = choice(model, controls, "Variant")
	return h.div.class("flex items-center gap-3 text-ui").children(
		IconButton(
			h,
			{
				label: "Favorite trace",
				size: choice(model, controls, "Size"),
				isDisabled: choice(model, controls, "State") === "disabled",
				shape: choice(model, controls, "Shape"),
				variant,
				tone: variant === "ghost" ? (model.checked ? "primary" : "muted") : undefined,
			},
			[Icon(h, model.checked ? "StarFilledIcon" : "StarIcon")],
		)
			.attr("aria-pressed", model.checked ? "true" : "false")
			.on("click", Msg.Toggle()),
		h.span
			.class("w-24")
			.attr("role", "status")
			.children(model.checked ? "Favorited" : "Not favorited"),
		AppTooltip(h, {}),
	)
}
