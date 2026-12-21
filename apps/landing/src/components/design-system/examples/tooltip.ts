import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { tooltipTrigger, type TriggerOptions } from "@maple/views/kit/TooltipTrigger"
import { choice, type Example } from "../model"

export const controls = {
	Content: ["text", "title", "icon", "rows"],
	Side: ["top", "right", "bottom", "left"],
} as const

const formats = {
	text: {},
	title: { title: "95th percentile" },
	icon: { title: "95th percentile", icon: "CircleInfoIcon", tone: "info" },
	rows: {
		title: "Request duration",
		rows: [
			{ label: "p50", value: "62 ms", tone: "ok" },
			{ label: "p95", value: "175 ms", tone: "warn" },
			{ label: "p99", value: "510 ms", tone: "crit" },
		],
	},
} satisfies Record<(typeof controls.Content)[number], TriggerOptions>

export const example: Example = (h, model) =>
	h.div.children(
		h.span
			.class(
				"rounded-sm underline decoration-dotted underline-offset-4 cursor-help focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-4",
			)
			.attrs({
				tabindex: "0",
				...tooltipTrigger("95% of requests finished in this time or less.", {
					side: choice(model, controls, "Side"),
					...formats[choice(model, controls, "Content")],
				}),
			})
			.children("p95 latency"),
		AppTooltip(h, {}),
	)
