import { Icon } from "@maple/views/kit/Icon"
import { TabsView } from "@maple/views/kit/Tabs"
import { choice, Msg, type Example } from "../model"

export const controls = {
	Variant: ["default", "underline"],
	Orientation: ["horizontal", "vertical"],
	Size: ["default", "sm", "lg"],
	Content: ["icons", "text", "counts"],
} as const

export const example: Example = (h, model) =>
	TabsView(h, {
		variant: choice(model, controls, "Variant"),
		idBase: 1,
		orientation: choice(model, controls, "Orientation"),
		size: choice(model, controls, "Size"),
		count:
			choice(model, controls, "Content") === "counts"
				? (value) => (value === "metrics" ? "6" : value === "logs" ? "12" : "8")
				: undefined,
		tabContent:
			choice(model, controls, "Content") === "icons"
				? (value, label) => [
						Icon(
							h,
							value === "metrics"
								? "ChartLineIcon"
								: value === "logs"
									? "LayersIcon"
									: "ServerIcon",
						),
						label,
					]
				: undefined,
		ariaLabel: "Checkout signals",
		values: ["metrics", "logs", "traces"],
		labels: ["Metrics", "Logs", "Traces"],
		selected: model.value || "metrics",
		onSelect: (value) => Msg.Change({ value }),
		className: "w-full max-w-sm items-center",
		listClassName: "max-w-full overflow-x-auto data-[orientation=vertical]:overflow-visible",
		tabClassName: "max-sm:text-ui max-sm:px-1 max-sm:gap-1",
		panelClassName: "min-w-0 w-full py-4 text-center text-ui font-mono wrap-anywhere",
		panel: (value) => [
			value === "metrics"
				? "p95 · 175 ms"
				: value === "logs"
					? "INFO · Order created"
					: "POST /checkout · 203 ms",
		],
	})
