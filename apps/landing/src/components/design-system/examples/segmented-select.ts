import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect, MultiSegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Size: ["default", "xs", "sm", "lg"],
	"First group": ["time range", "view"],
	State: ["enabled", "disabled"],
} as const
export const example: Example = (h, model) => {
	const size = choice(model, controls, "Size")
	const isDisabled = choice(model, controls, "State") === "disabled"
	const isView = choice(model, controls, "First group") === "view"
	const percentiles = (model.settings.Percentiles ?? "p50,p95").split(",").filter(Boolean)
	return h.div.class("grid gap-6 justify-items-center text-xs text-muted-foreground").children(
		h.div.class("grid gap-2 justify-items-center").children(
			isView ? "View" : "Time range",
			isView
				? SegmentedSelect(h, {
						size,
						isDisabled,
						ariaLabel: "View",
						value: model.settings.view ?? "line",
						options: [
							{
								value: "line",
								label: "",
								ariaLabel: "Line chart",
								icon: Icon(h, "ChartLineIcon"),
							},
							{
								value: "bars",
								label: "",
								ariaLabel: "Bar chart",
								icon: Icon(h, "ChartBarIcon"),
							},
							{ value: "grid", label: "", ariaLabel: "Grid", icon: Icon(h, "GridIcon") },
						],
						onChange: (value) => Msg.Pick({ name: "view", value }),
					})
				: SegmentedSelect(h, {
						size,
						isDisabled,
						ariaLabel: "Time range",
						value: model.value || "1h",
						options: ["15m", "1h", "6h", "24h"].map((value) => ({ value, label: value })),
						onChange: (value) => Msg.Change({ value }),
					}),
		),
		h.div.class("grid gap-2 justify-items-center").children(
			"Percentiles",
			MultiSegmentedSelect(h, {
				size: size === "sm" || size === "xs" ? "sm" : "default",
				isDisabled,
				ariaLabel: "Percentiles",
				value: percentiles,
				options: ["p50", "p95", "p99"].map((value) => ({
					value,
					label: value,
					ariaLabel: value,
					icon: Icon(h, "ChartLineIcon", { className: "size-3.5 text-muted-foreground" }),
				})),
				onToggle: (value) => {
					const selected = new Set(percentiles)
					if (selected.has(value)) selected.delete(value)
					else selected.add(value)
					return Msg.Pick({ name: "Percentiles", value: [...selected].join(",") })
				},
			}),
		),
	)
}
