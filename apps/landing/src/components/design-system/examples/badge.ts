import { Badge } from "@maple/views/kit/Display"
import { choice, type Example } from "../model"

const groups = {
	Status: [
		["ok", "Healthy"],
		["warn", "Degraded"],
		["crit", "Offline"],
		["info", "Deploying"],
		["done", "Complete"],
		["live", "Live"],
		["live-outline", "Streaming"],
	],
	Interface: [
		["default", "New"],
		["secondary", "Queued"],
		["outline", "Draft"],
		["muted", "Paused"],
		["sunken", "Internal"],
		["destructive", "Failed"],
		["info-outline", "Beta"],
		["primary-outline", "Selected"],
		["warn-outline", "Expiring"],
	],
	Metadata: [
		["agent", "Agent"],
		["trace", "Trace"],
		["namespace", "checkout"],
		["meta", "8 spans"],
		["tag", "region:west"],
	],
	Charts: [
		["chart-1", "Gateway"],
		["chart-2", "Checkout"],
		["chart-3", "Orders"],
		["chart-4", "Database"],
		["chart-5", "Queue"],
		["chart-p50", "p50"],
	],
} as const
export const controls = {
	Group: ["Status", "Interface", "Metadata", "Charts"],
	Size: ["default", "xs", "dense", "sm", "lg"],
	Shape: ["default", "pill"],
	Text: ["default", "mono", "caps"],
	Weight: ["medium", "normal", "semibold"],
} as const

export const example: Example = (h, model) => {
	const group = groups[choice(model, controls, "Group")]
	const text = choice(model, controls, "Text")
	return h.div.class("flex flex-wrap gap-x-3 gap-y-6 justify-center items-start").children(
		group.map(([variant, label]) =>
			h.div.class("grid justify-items-center min-w-24 gap-2").children(
				Badge(h, {
					variant,
					size: choice(model, controls, "Size"),
					pill: choice(model, controls, "Shape") === "pill",
					mono: text === "mono",
					caps: text === "caps",
					weight: choice(model, controls, "Weight"),
				}).children(label),
				h.code.class("text-xs text-muted-foreground").children(variant),
			),
		),
	)
}
