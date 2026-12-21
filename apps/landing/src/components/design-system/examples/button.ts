import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Variant: [
		"default",
		"secondary",
		"outline",
		"ghost",
		"link",
		"dashed",
		"chip",
		"chip-primary",
		"ghost-muted",
		"ghost-primary",
		"destructive",
		"destructive-outline",
		"destructive-ghost",
	],
	Size: ["default", "2xs", "xs", "sm", "lg", "xl"],
	Shape: ["default", "pill"],
	Font: ["sans", "mono"],
	Icon: ["none", "leading", "trailing"],
} as const

export const example: Example = (h, model) => {
	const options = {
		variant: choice(model, controls, "Variant"),
		size: choice(model, controls, "Size"),
		shape: choice(model, controls, "Shape"),
		mono: choice(model, controls, "Font") === "mono",
	}
	const placement = choice(model, controls, "Icon")
	const destructive = options.variant.startsWith("destructive")
	const glyph = destructive ? "TrashIcon" : "FloppyDiskIcon"
	const label = destructive ? "Delete filter" : "Save filter"
	return h.div.class("grid gap-6 justify-items-center").children(
		h.div.class("grid gap-4 sm:flex sm:flex-wrap sm:justify-center sm:items-center sm:gap-5").children(
			(["Ready", "Loading", "Disabled"] as const).map((state) =>
				h.div
					.class(
						"grid grid-cols-[1fr_auto] items-center gap-3 justify-items-start sm:grid-cols-1 sm:justify-items-center",
					)
					.children(
						Button(
							h,
							{
								...options,
								isLoading: state === "Loading",
								isDisabled: state === "Disabled",
							},
							[
								placement === "leading" &&
									Icon(h, glyph, {
										className: state === "Loading" ? "invisible" : undefined,
									}),
								label,
								placement === "trailing" &&
									Icon(h, glyph, {
										className: state === "Loading" ? "invisible" : undefined,
									}),
							],
						).on("click", Msg.Change({ value: options.variant })),
						h.span.class("text-xs text-muted-foreground").children(state),
					),
			),
		),
		h.span
			.class("text-xs text-muted-foreground")
			.attr("role", "status")
			.children(model.value === options.variant ? `Selected · ${model.value}` : "Try the ready button"),
	)
}
