// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import type { DeploymentEdge, DeploymentResource } from "@maple/domain/deployments"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import {
	fitLabel,
	LABEL_GAP,
	labelChars,
	type WiringNode,
	type WiringTone,
	wiringLayout,
} from "./deployment-wiring"

// The runtime wiring a deploy declared (Worker bindings, queues and their consumers), drawn from
// infrastructure state rather than traffic, so idle bindings show too.

const TONE_CLASS = {
	service: "text-chart-1",
	queue: "text-chart-2",
	storage: "text-chart-3",
	database: "text-chart-4",
	object: "text-chart-5",
	workflow: "text-primary",
	other: "text-muted-foreground",
} as const satisfies Record<WiringTone, string>

const TONE_LABEL = {
	service: "Service binding",
	queue: "Queue",
	storage: "R2 and KV",
	database: "Hyperdrive",
	object: "Durable Object",
	workflow: "Workflow",
	other: "Other",
} as const satisfies Record<WiringTone, string>

const label = <M>(h: Html.H<M>, node: WiringNode, x: number, anchor: "start" | "end") =>
	h.svgText
		.attrs({
			x: String(anchor === "end" ? Num.subtract(x, LABEL_GAP) : Num.sum(x, LABEL_GAP)),
			y: String(Num.sum(node.y, node.kind ? -2 : 4)),
			"text-anchor": anchor,
			class: node.external ? "fill-muted-foreground text-2xs" : "fill-foreground text-2xs",
		})
		.children(fitLabel(node.service ?? node.label, labelChars(x, anchor)))

const kindLabel = <M>(h: Html.H<M>, node: WiringNode, x: number, anchor: "start" | "end") =>
	node.kind
		? h.svgText
				.attrs({
					x: String(anchor === "end" ? Num.subtract(x, LABEL_GAP) : Num.sum(x, LABEL_GAP)),
					y: String(Num.sum(node.y, 10)),
					"text-anchor": anchor,
					class: "fill-muted-foreground text-3xs",
				})
				.children(fitLabel(node.kind, labelChars(x, anchor)))
		: null

const dot = <M>(h: Html.H<M>, node: WiringNode, x: number) =>
	h.circle.attrs({
		cx: String(x),
		cy: String(node.y),
		r: "3.5",
		class: node.external ? "fill-muted-foreground" : "fill-foreground",
	})

export const DeploymentWiring = <M>(
	h: Html.H<M>,
	options: {
		readonly resources: ReadonlyArray<DeploymentResource>
		readonly edges: ReadonlyArray<DeploymentEdge>
	},
) => {
	const layout = wiringLayout(options.resources, options.edges)
	if (layout.paths.length === 0)
		return Typography(h, { size: "sm", tone: "muted" }).children(
			"This deploy declared no runtime bindings.",
		)
	return h.div.children(
		h.svg
			.attrs({
				viewBox: `0 0 ${layout.width} ${layout.height}`,
				class: "mx-auto block w-full max-w-xl",
				role: "img",
				"aria-label": `${layout.paths.length} ${layout.paths.length === 1 ? "binding" : "bindings"}, listed below`,
			})
			.children(
				...Arr.map(layout.paths, (p) =>
					h.path.attrs({
						d: p.d,
						fill: "none",
						stroke: "currentColor",
						"stroke-width": "1.3",
						"stroke-opacity": "0.65",
						class: TONE_CLASS[p.tone],
						"aria-label": p.title,
					}),
				),
				...Arr.flatMap(layout.sources, (n) => [
					dot(h, n, layout.leftX),
					label(h, n, layout.leftX, "end"),
					kindLabel(h, n, layout.leftX, "end"),
				]),
				...Arr.flatMap(layout.targets, (n) => [
					dot(h, n, layout.rightX),
					label(h, n, layout.rightX, "start"),
					kindLabel(h, n, layout.rightX, "start"),
				]),
			),
		// The graph's text alternative: each binding, one item per edge.
		h.ul.attrs({ class: "sr-only" }).children(...Arr.map(layout.paths, (p) => h.li.children(p.title))),
		HStack(h, { gap: "3", wrap: true, className: "mt-2" }).children(
			...Arr.map(layout.tones, (tone) =>
				HStack(h, { gap: "1.5", align: "center" }).children(
					h.span.attrs({
						class: `inline-block h-0.5 w-3 rounded-full bg-current ${TONE_CLASS[tone]}`,
						"aria-hidden": "true",
					}),
					Typography(h, { size: "xs", tone: "muted" }).children(TONE_LABEL[tone]),
				),
			),
		),
	)
}
