import type { Html } from "effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"
import { TOOL_MARKS } from "./tool-marks"

// A tool's own mark in the text colour, or a tile with its first letter where we have none. Whether
// Maple ships a script for the tool is said in words beside it.

/** Short names an agent may choose for a product of these. */
const ALIASES: ReadonlyArray<readonly [string, keyof typeof TOOL_MARKS]> = [
	["loki", "grafana"],
	["tempo", "grafana"],
	["mimir", "grafana"],
	["kibana", "elastic"],
	["aws", "cloudwatch"],
	["amazon", "cloudwatch"],
	["gcp", "googlecloud"],
	["stackdriver", "googlecloud"],
	["microsoftazure", "azure"],
	["applicationinsights", "azure"],
	["appinsights", "azure"],
	["logtail", "betterstack"],
	["signalfx", "splunk"],
	["ga4", "googleanalytics"],
]

/** The longest first, so a longer name is never taken for a shorter one it starts with. */
const NAMES: ReadonlyArray<readonly [string, keyof typeof TOOL_MARKS]> = Arr.sort(
	[...Arr.map(Rec.keys(TOOL_MARKS), (id) => [id, id] as const), ...ALIASES],
	Order.flip(Order.mapInput(Order.Number, ([name]: readonly [string, unknown]) => name.length)),
)

/** `grafana-loki` and `sentry-eu` have the marks of Grafana and Sentry. */
export const markOf = (tool: string): keyof typeof TOOL_MARKS | null => {
	const plain = Str.replaceAll("-", "")(tool)
	return Option.match(
		Arr.findFirst(NAMES, ([name]) => Str.startsWith(name)(plain)),
		{ onNone: () => null, onSome: ([, id]) => id },
	)
}

/** Decorative: the tool's name or signal stands beside it. */
export const ToolMark = <M>(h: Html.H<M>, tool: string, name: string) => {
	const svg = (box: string) =>
		h.svg.attrs({ class: "size-4 shrink-0", viewBox: box, "aria-hidden": "true" })
	if (Str.startsWith("signoz")(tool))
		return svg("0 0 24 24").children(
			h.path.attrs({
				d: "M1.5 12C4.5 6.6 8 4.4 12 4.4S19.5 6.6 22.5 12C19.5 17.4 16 19.6 12 19.6S4.5 17.4 1.5 12Z",
				stroke: "currentColor",
				"stroke-width": "2.2",
				fill: "none",
			}),
			h.circle.attrs({ cx: "12", cy: "12", r: "3.6", fill: "currentColor" }),
		)
	const mark = markOf(tool)
	return mark === null
		? HStack(h, {
				as: "span",
				justify: "center",
				className:
					"size-4 shrink-0 rounded-xs bg-surface-strong text-3xs font-semibold text-foreground",
			})
				.attr("aria-hidden", "true")
				.children(Str.toUpperCase(Str.takeLeft(1)(name)))
		: svg(TOOL_MARKS[mark].box).children(h.path.attrs({ d: TOOL_MARKS[mark].path, fill: "currentColor" }))
}
