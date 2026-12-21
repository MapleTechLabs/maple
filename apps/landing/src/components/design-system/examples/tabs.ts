import { TabsView } from "@maple/views/kit/Tabs"
import { choice, Msg, type Example } from "../model"

export const controls = { Variant: ["default", "underline"] } as const

export const example: Example = (h, model) =>
	TabsView(h, {
		variant: choice(model, controls, "Variant"),
		idBase: 1,
		ariaLabel: "Checkout signals",
		values: ["metrics", "logs", "traces"],
		labels: ["Metrics", "Logs", "Traces"],
		selected: model.value || "metrics",
		onSelect: (value) => Msg.Change({ value }),
		className: "w-full max-w-xs items-center",
		panelClassName: "w-full py-4 text-center text-ui font-mono",
		panel: (value) => [
			value === "metrics"
				? "p95 · 175 ms"
				: value === "logs"
					? "INFO · Order created"
					: "POST /checkout · 203 ms",
		],
	})
