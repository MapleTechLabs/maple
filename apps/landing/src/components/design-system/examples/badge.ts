import { Icon } from "@maple/views/kit/Icon"
import { Badge } from "@maple/views/kit/Display"
import { choice, type Example } from "../model"

const groups = {
	Status: [
		["ok", "Healthy", "CircleCheckIcon"],
		["warn", "Degraded", "AlertWarningIcon"],
		["crit", "Offline", "CircleXmarkIcon"],
		["info", "Deploying", "ClockIcon"],
		["done", "Complete", "CheckIcon"],
		["live", "Live", "BoltIcon"],
		["live-outline", "Streaming", "ChartLineIcon"],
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
	"Status icons": ["show", "hide"],
	Weight: ["medium", "normal", "semibold"],
} as const

// Keep smaller groups on one row where they fit, and split larger ones evenly.
const columns = {
	Status: "@[26rem]:basis-1/4 @[46rem]:basis-1/7",
	Interface: "@[23rem]:basis-1/3",
	Metadata: "@[22rem]:basis-1/3 @[36rem]:basis-1/5",
	Charts: "@[20rem]:basis-1/3 @[40rem]:basis-1/6",
} as const

export const example: Example = (h, model) => {
	const group = choice(model, controls, "Group")
	const text = choice(model, controls, "Text")
	return h.div
		.class("@container w-full max-w-3xl flex flex-wrap gap-y-6 justify-center items-start")
		.children(
			groups[group].map(([variant, label, icon]) => {
				return h.div.class(`grid justify-items-center basis-1/2 gap-2 ${columns[group]}`).children(
					Badge(h, {
						variant,
						size: choice(model, controls, "Size"),
						pill: choice(model, controls, "Shape") === "pill",
						mono: text === "mono",
						caps: text === "caps",
						weight: choice(model, controls, "Weight"),
					}).children(
						choice(model, controls, "Status icons") === "show" &&
							icon !== undefined &&
							Icon(h, icon),
						label,
					),
					h.code.class("text-xs text-muted-foreground").children(variant),
				)
			}),
		)
}
