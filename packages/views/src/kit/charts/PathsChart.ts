// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import {
	columnHeaderOf,
	fillOpacity,
	isNodeDim,
	nodeFillClass,
	nodeLabelLayout,
	PATHS_COLUMN_HEADER_CLASS,
	PATHS_HALO,
	type PathsChartInputs,
	type PathsLabels,
	pathsLabels,
	ribbonClass,
} from "../../charts/paths-chart"
import {
	layoutPaths,
	NODE_W,
	type PathLink,
	type PlacedNode,
	ribbon,
	toGraph,
} from "../../charts/paths-layout"
import { chartFrameClass } from "../chart-frame.helpers"
import { typographyClass } from "../typography.helpers"
import { ChartNoData } from "../ChartFrame"
import { styleText } from "../style-text"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"
import { PathsTooltip } from "./PathsTooltip"

// `PathsChart` (Effect UI), as `../../charts/paths-chart`: the flows out of (or into) an anchor
// event as SVG ribbons. The hovered node id is the chart Model's `activeKey`.

export type { PathsChartInputs } from "../../charts/paths-chart"

const NodeGroup = <M>(
	h: Html.H<M>,
	node: PlacedNode,
	reverse: boolean,
	dim: boolean,
	labels: PathsLabels,
	onMessage: (message: Message) => M,
) => {
	const { labelLeft, textX, textY, showText, twoLine, countInline, label, hit } = nodeLabelLayout(
		node,
		reverse,
		labels,
	)
	return h.g
		.attrs({
			style: styleText({ opacity: dim ? "0.45" : "1", transition: "opacity 140ms ease" }),
			"data-slot": "paths-node",
		})
		.on("pointerenter", onMessage(Message.EnteredLegendItem({ key: node.id })))
		.children(
			h.rect.attrs({
				x: String(node.x),
				y: String(node.y),
				width: String(NODE_W),
				height: String(node.h),
				rx: "3",
				class: nodeFillClass(node.kind),
			}),
			h.rect.attrs({
				x: String(hit.x),
				y: String(hit.y),
				width: String(hit.width),
				height: String(hit.height),
				fill: "transparent",
				"data-slot": "paths-node-hit",
			}),
			showText &&
				h.svgText
					.attrs({
						x: String(textX),
						y: String(textY),
						"text-anchor": labelLeft ? "start" : "end",
						class: cn(
							typographyClass({ size: "2xs", weight: "medium" }),
							node.kind === "event" ? "fill-foreground" : "fill-muted-foreground",
						),
						style: styleText(PATHS_HALO),
					})
					.children(
						label,
						(countInline || twoLine) && " ",
						(countInline || twoLine) &&
							h.tspan
								.attrs({
									x: twoLine ? String(textX) : undefined,
									dy: twoLine ? "13" : undefined,
									class: "fill-muted-foreground text-3xs font-normal tabular-nums",
								})
								.children(formatNumber(node.count)),
					),
		)
}

export const PathsChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & PathsChartInputs) => {
	const { model, onMessage } = options
	const { nodes, links } = toGraph(options.data)
	const { containerWidth: width, containerHeight: height } = model
	const reverse = options.direction === "before"
	const graph = width > 0 && height > 0 ? layoutPaths(nodes, links, width, height, reverse) : undefined
	const foundAnchor = Arr.findFirst(nodes, (node) => node.column === 0)
	if (Option.isNone(foundAnchor) || foundAnchor.value.count <= 0) {
		return ChartNoData(h, { className: options.className })
	}
	const anchor = foundAnchor.value
	const labels = pathsLabels(graph, width)
	const hover = Option.getOrNull(model.activeKey)
	const hoveredNode = hover === null ? undefined : graph?.nodes.get(hover)
	const isLit = (link: PathLink) => hover !== null && (link.source === hover || link.target === hover)
	return h.div
		.attrs({ class: chartFrameClass("plot", options.className), "data-slot": "paths-chart" })
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.on("pointerleave", onMessage(Message.LeftChart()))
		.children(
			graph !== undefined &&
				h.svg
					.attrs({
						viewBox: `0 0 ${width} ${height}`,
						class: "block h-full w-full overflow-visible",
					})
					.children(
						Arr.map(graph.columns, (column, index) => {
							const header = columnHeaderOf(graph, column, index, reverse)
							return h.svgText
								.attrs({
									x: String(header.x),
									y: "11",
									"text-anchor": header.anchor,
									class: PATHS_COLUMN_HEADER_CLASS,
								})
								.children(header.label)
						}),
						h.line.attrs({
							x1: "0",
							y1: "20",
							x2: String(width),
							y2: "20",
							class: "stroke-border-subtle",
							"stroke-width": "1",
						}),
						Arr.map(graph.links, (link) => {
							const kind = graph.nodes.get(link.target)?.kind ?? "event"
							const lit = isLit(link)
							return h.path.attrs({
								d: ribbon(link.x0, link.sy, link.x1, link.ty, link.h),
								class: ribbonClass(kind),
								style: styleText({
									"fill-opacity": String(fillOpacity(kind, lit, hover !== null && !lit)),
									transition: "fill-opacity 140ms ease",
								}),
							})
						}),
						Arr.map([...graph.nodes.values()], (node) =>
							NodeGroup(
								h,
								node,
								reverse,
								isNodeDim(node, hover, links, isLit),
								labels,
								onMessage,
							),
						),
					),
			hoveredNode !== undefined &&
				graph !== undefined &&
				PathsTooltip(h, { node: hoveredNode, anchor, graph, links, width, height, reverse }),
		)
}
