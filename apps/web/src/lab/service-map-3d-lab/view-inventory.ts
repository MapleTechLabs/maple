// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatErrorRate } from "@maple/ui/lib/format"
import { health, HEALTH_COLOR } from "../../native/model/service-map/three/spatial-layout"
import type { Node3D } from "../../native/model/service-map/three/types"
import { SERVICE_MAP_3D_TOPOLOGY } from "../service-map-3d/fixture"
import { Lab3dMessage as Message, type Lab3dModel as Model } from "./model"
import { Array as Arr, Order, String as Str } from "effect"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Input } from "@maple/views/kit/Input"
import { StatusDot } from "@maple/views/kit/StatusDot"

// The service inventory with nothing selected: the searchable list sorted by error rate.

export const topology = SERVICE_MAP_3D_TOPOLOGY
type H = Html.H<Message>

export const healthDot = (h: H, node: Node3D) =>
	StatusDot(h, { tone: "custom" }).attr(
		"style",
		styleText({ backgroundColor: HEALTH_COLOR[health(node.errorRate)] }),
	)

const ROW_CLASS =
	"group flex w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-surface-strong active:bg-surface-strong focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"

const row = (h: H, node: Node3D) =>
	h.button
		.class(ROW_CLASS)
		.attrs({ type: "button", "aria-label": `Inspect ${node.label}` })
		.key(node.id)
		.on("click", Message.ClickedNode({ nodeId: node.id }))
		.children(
			healthDot(h, node),
			h.span
				.class("min-w-0 flex-1")
				.children(
					h.span.class("block truncate text-xs").children(node.label),
					h.span
						.class("mt-0.5 block text-3xs text-muted-foreground")
						.children(node.kind === "service" ? node.namespace : node.kind),
				),
			h.span
				.class("shrink-0 text-2xs tabular-nums text-muted-foreground")
				.children(formatErrorRate(node.errorRate)),
		)

const header = (h: H, model: Model) =>
	h.div.class("border-b p-4").children(
		h.div
			.class("flex items-center justify-between")
			.children(
				h.h2.class("text-xs font-semibold").children("Services & dependencies"),
				h.span.class("text-xs text-muted-foreground").children(String(topology.nodes.length)),
			),
		h.p.class("mt-2 text-2xs text-muted-foreground").children("Select a node to inspect its calls."),
		Input(h, { id: "service-map-3d-find", className: "mt-4 h-8 text-base sm:text-xs" })
			.attrs({ "aria-label": "Find a service", placeholder: "Find a service…" })
			.value(model.query)
			.on("input", ({ value }) => Message.ChangedQuery({ value })),
	)

export const inventory = (h: H, model: Model) => {
	const needle = Str.toLowerCase(Str.trim(model.query))
	const sorted = Arr.sort(
		Arr.filter(topology.nodes, (node) =>
			Str.includes(needle)(`${node.label} ${node.namespace} ${node.kind}`),
		),
		Order.flip(Order.mapInput(Order.Number, (node: { readonly errorRate: number }) => node.errorRate)),
	)
	const countOf = (level: "elevated" | "degraded") =>
		Arr.filter(topology.nodes, (node) => health(node.errorRate) === level).length
	const degraded = countOf("elevated")
	const failing = countOf("degraded")
	return h.aside
		.class(
			"flex h-96 min-h-0 flex-col overflow-hidden border-t bg-background xl:h-auto xl:border-t-0 xl:border-l",
		)
		.attr("aria-label", "Service inventory")
		.children(
			header(h, model),
			h.div
				.class(
					"flex items-center justify-between border-b px-4 py-2.5 text-2xs text-muted-foreground",
				)
				.children(
					h.span.class("whitespace-nowrap").children("By error rate"),
					h.span
						.class("whitespace-nowrap")
						.children(
							h.span
								.class(degraded > 0 ? "text-severity-warn" : "")
								.children(`${degraded} degraded`),
							" · ",
							h.span
								.class(failing > 0 ? "text-severity-error" : "")
								.children(`${failing} error`),
						),
				),
			h.div.class("min-h-0 flex-1 overflow-y-auto py-1").children(
				sorted.length === 0
					? [
							h.p
								.class("p-4 text-xs text-muted-foreground")
								.children(`No services match “${model.query}”.`),
						]
					: [],
				Arr.map(sorted, (node) => row(h, node)),
			),
			h.p
				.class("border-t px-4 py-3 text-3xs leading-relaxed text-muted-foreground")
				.children("Sample health thresholds", h.br, "Degraded > 1% · Error > 5% errors"),
		)
}
