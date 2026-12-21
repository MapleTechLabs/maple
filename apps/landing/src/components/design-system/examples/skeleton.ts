import {
	Skeleton,
	SkeletonBlock,
	SkeletonMeter,
	SkeletonLine,
	SkeletonList,
	SkeletonSwitch,
} from "@maple/views/kit/Skeleton"
import { choice, type Example } from "../model"

export const controls = { Shape: ["text", "list", "panel", "meter", "switch"] } as const

export const example: Example = (h, model) => {
	const variant = choice(model, controls, "Shape")
	const region = h.div
		.class(variant === "switch" ? "grid" : "grid gap-3 w-full max-w-xs")
		.attrs({ role: "status", "aria-label": "Loading services" })
	switch (variant) {
		case "list":
			return region.children(SkeletonList(h, { rows: 3, gap: "2" }))
		case "panel":
			return region.children(SkeletonBlock(h, { height: "32" }))
		case "meter":
			return region.children(SkeletonMeter(h))
		case "switch":
			return region.children(SkeletonSwitch(h))
		case "text":
			return region.children(
				SkeletonLine(h, { width: "28" }),
				Skeleton(h, { className: "h-3 w-full" }),
				Skeleton(h, { className: "h-3 w-4/5" }),
			)
	}
}
