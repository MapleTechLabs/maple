// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatErrorRate } from "@maple/ui/lib/format"
import {
	formatLatency,
	formatRate,
	health,
	HEALTH_LABEL,
} from "../../native/model/service-map/three/spatial-layout"
import type { Node3D } from "../../native/model/service-map/three/types"
import { machineBadge } from "../../native/model/service-map/badge"
import { Lab3dMessage as Message } from "./model"
import { healthDot, topology } from "./view-inventory"
import { Array as Arr, String as Str } from "effect"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Button } from "@maple/views/kit/Button"

// The service inventory with a node selected: the inspector with its inbound and outbound calls.

type H = Html.H<Message>

const nodesById = new Map(Arr.map(topology.nodes, (node) => [node.id, node]))
const SEVERITY = { healthy: "info", elevated: "warn", degraded: "error" } as const

const CALL_CLASS =
	"flex w-full flex-col gap-1.5 px-4 py-2.5 text-left text-xs hover:bg-surface-strong active:bg-surface-strong focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"

const calls = (h: H, selected: Node3D, direction: "Inbound" | "Outbound") => {
	const edges = Arr.filter(topology.edges, (edge) =>
		direction === "Inbound" ? edge.target === selected.id : edge.source === selected.id,
	)
	return h.section
		.class("border-b py-4")
		.key(direction)
		.children(
			h.h3
				.class("mb-2 flex justify-between px-4 text-xs text-muted-foreground")
				.children(h.span(`${direction} calls`), h.span(String(edges.length))),
			edges.length === 0
				? [
						h.p
							.class("px-4 py-2 text-xs text-muted-foreground")
							.children(`No ${Str.toLowerCase(direction)} calls in this sample.`),
					]
				: [],
			Arr.flatMap(edges, (edge) => {
				const node = nodesById.get(direction === "Inbound" ? edge.source : edge.target)
				if (node === undefined) return []
				return [
					h.button
						.class(CALL_CLASS)
						.attr("type", "button")
						.key(`${edge.source}:${edge.target}`)
						.on("click", Message.ClickedNode({ nodeId: node.id }))
						.children(
							h.span
								.class("flex w-full items-center gap-2")
								.children(
									healthDot(h, node),
									h.span.class("truncate").children(node.label),
									h.span.class("ml-auto text-muted-foreground").children("→"),
								),
							h.span
								.class("pl-3.5 text-muted-foreground")
								.children(
									`${formatRate(edge.callsPerSecond)} · ${formatLatency(edge.p95LatencyMs)} p95`,
								),
						),
				]
			}),
		)
}

export const inspector = (h: H, selected: Node3D) => {
	const badge = machineBadge(selected)
	const status = health(selected.errorRate)
	return h.aside
		.class(
			"flex max-h-120 min-h-80 flex-col overflow-y-auto border-t bg-background xl:max-h-none xl:min-h-0 xl:border-t-0 xl:border-l",
		)
		.attr("aria-label", "Service inspector")
		.children(
			h.div.class("border-b p-4").children(
				Button(h, { variant: "ghost", size: "xs", className: "-ml-2 mb-4 text-muted-foreground" }, [
					"← All services",
				]).on("click", Message.ClickedNode({ nodeId: null })),
				h.div
					.class("mb-1 flex items-center gap-2")
					.children(
						healthDot(h, selected),
						h.h2.class("min-w-0 break-all text-sm font-semibold").children(selected.label),
					),
				h.p
					.class("text-xs text-muted-foreground")
					.children(`${selected.namespace}${badge === null ? "" : ` / ${badge.label}`}`),
				h.div
					.class("mt-4 inline-flex items-center gap-1.5 text-xs capitalize")
					.attr("style", styleText({ color: `var(--color-severity-${SEVERITY[status]})` }))
					.children(
						HEALTH_LABEL[status],
						h.span
							.class("text-muted-foreground")
							.children(`· ${formatErrorRate(selected.errorRate)} errors`),
					),
			),
			h.dl
				.class("grid grid-cols-2 gap-4 border-b p-4 text-xs")
				.children(
					h.div(
						h.dt.class("mb-1.5 text-muted-foreground").children("Throughput"),
						h.dd.class("text-base tabular-nums").children(formatRate(selected.throughput)),
					),
					h.div(
						h.dt.class("mb-1.5 text-muted-foreground").children("p95 latency"),
						h.dd.class("text-base tabular-nums").children(formatLatency(selected.p95LatencyMs)),
					),
				),
			calls(h, selected, "Inbound"),
			calls(h, selected, "Outbound"),
			h.p
				.class("mt-auto p-4 text-2xs leading-relaxed text-muted-foreground")
				.children("Select a connected service to follow the request path."),
		)
}
