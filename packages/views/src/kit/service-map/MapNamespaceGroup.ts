// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { getValueHue } from "@maple/ui/lib/colors"
import { Array as Arr } from "effect"
import type { EffectiveGraph } from "../../service-map/map/graph"
import { namespaceBoxRects } from "../../service-map/map/namespace-group"
import type { Positions } from "../../service-map/map/service-map"
import type { MeasuredNode } from "../../service-map/xyflow/geometry"
import { Badge } from "../Display"
import { FlowNode } from "../flow/FlowCanvas"
import { Icon } from "../Icon"
import { Pressable } from "../Pressable"
import { styleText } from "../style-text"
import { Typography } from "../Typography"

// The dotted namespace boxes (Effect UI), as `service-map/map/namespace-group`, which keeps their
// geometry. Foldkit stopped the collapse click's propagation; here nothing above it listens: the
// pane is the nodes layer's sibling, not its parent.

const box = <M>(h: Html.H<M>, label: string, hue: number, onCollapse: M) =>
	h.div
		.class(
			"pointer-events-none h-full w-full rounded-xl border-[1.5px] border-dashed border-namespace-edge bg-namespace-wash",
		)
		.attr("style", styleText({ "--namespace-hue": String(hue) }))
		.children(
			Badge(h, {
				variant: "namespace",
				size: "xs",
				weight: "semibold",
				className:
					"pointer-events-auto absolute left-2.5 top-2 h-auto max-w-[calc(100%-1.25rem)] gap-1.5 px-1.5 py-0.5 sm:h-auto",
			}).children(
				Typography(h, { truncate: true }).children(label),
				Pressable(h, {
					className: "shrink-0 opacity-60 transition-opacity hover:opacity-100 active:opacity-100",
				})
					.attr("title", `Collapse ${label} into one node`)
					.on("click", onCollapse)
					.children(Icon(h, "MinimizeIcon", { size: 10 })),
			),
		)

/** One box per namespace around its measured nodes, painted behind them. */
export const NamespaceBoxes = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Readonly<Record<string, MeasuredNode>>,
	onCollapse: (namespace: string) => M,
) =>
	Arr.map(namespaceBoxRects(graph, positions, measured), (rect) =>
		FlowNode(h, {
			id: rect.id,
			type: "namespaceGroup",
			position: rect.position,
			measured: true,
			focusable: false,
			style: { width: `${rect.width}px`, height: `${rect.height}px`, "pointer-events": "none" },
		}).children(box(h, rect.namespace, getValueHue(rect.namespace) ?? 0, onCollapse(rect.namespace))),
	)
