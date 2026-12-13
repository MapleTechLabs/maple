// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import "../../service-map/graph/service-map.css"
import type { Html } from "effect/ui/html"
import { arrowBase, arrowPath, edgeGeometry, arrowColor, trafficAccent } from "../../service-map/map/edge"
import { Eyebrow } from "../Eyebrow"
import { VStack } from "../Stack"
import { styleText } from "../style-text"

// Keep the placeholder's five connections consistent with the live routes.
const loadingLink = <M>(h: Html.H<M>, x: number, y: number, endY: number, delay: number, color: string) => {
	const end = arrowBase({ x: Num.sum(x, 54), y: endY })
	const { path } = edgeGeometry({ x, y }, end, [])
	return h.g
		.class("sm-load-edge")
		.attr("style", styleText({ animationDelay: `${delay}s` }))
		.children(
			h.path.attrs({
				d: path,
				stroke: "var(--muted-foreground)",
				"stroke-width": "1.25",
				"stroke-opacity": "0.58",
			}),
			h.svg
				.attrs({
					x: String(Num.sum(x, 7)),
					width: "31",
					height: "280",
					viewBox: `${Num.sum(x, 7)} 0 31 280`,
					overflow: "hidden",
				})
				.children(
					h.path
						.class("sm-load-particle")
						.attrs({
							d: path,
							stroke: trafficAccent(color),
							"stroke-width": "2.5",
							"stroke-linecap": "round",
							"stroke-dasharray": "6.5 28.5",
						})
						.attr("style", styleText({ animationDelay: `-${delay}s` })),
				),
			h.circle.attrs({
				cx: String(Num.sum(x, 3)),
				cy: String(y),
				r: "3",
				fill: "var(--card)",
				stroke: trafficAccent(color),
				"stroke-width": "1.4",
			}),
			h.path.attrs({ d: arrowPath(end), fill: arrowColor }),
		)
}

/** The map's loading skeleton (Effect UI), as `service-map/map/loading`. */
export const ServiceMapLoading = <Message>(h: Html.H<Message>) =>
	VStack(h, {
		gap: "6",
		align: "center",
		justify: "center",
		className: "service-map-loading h-full w-full px-6",
	}).children(
		h.svg
			.class("h-auto w-full max-w-[520px]")
			.attrs({ "aria-label": "Loading service map", fill: "none", role: "img", viewBox: "0 0 520 280" })
			.children(
				h.defs(
					h.pattern
						.attrs({
							height: "16",
							id: "sm-load-grid",
							patternUnits: "userSpaceOnUse",
							width: "16",
						})
						.children(
							h.circle.attrs({
								cx: "1",
								cy: "1",
								fill: "var(--muted-foreground)",
								opacity: "0.06",
								r: "1",
							}),
						),
				),
				h.rect.attrs({ fill: "url(#sm-load-grid)", height: "280", width: "520", x: "0", y: "0" }),
				loadingLink(h, 144, 132, 62, 0.15, "var(--service-1)"),
				loadingLink(h, 144, 148, 218, 0.25, "var(--service-1)"),
				loadingLink(h, 322, 62, 100, 0.35, "var(--service-6)"),
				loadingLink(h, 322, 210, 116, 0.45, "var(--service-3)"),
				loadingLink(h, 322, 226, 226, 0.55, "var(--service-3)"),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0s" }))
					.children(
						h.path.attrs({
							d: "M20,118 H137 Q144,118 144,125 V155 Q144,162 137,162 H20 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-1)",
							height: "43",
							width: "3",
							x: "20",
							y: "118.5",
						}),
						h.circle.attrs({ cx: "33", cy: "131", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "64.8",
							x: "42",
							y: "128",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "33",
							y: "146",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "63",
							y: "146",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "93",
							y: "146",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.08s" }))
					.children(
						h.path.attrs({
							d: "M198,40 H315 Q322,40 322,47 V77 Q322,84 315,84 H198 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-6)",
							height: "43",
							width: "3",
							x: "198",
							y: "40.5",
						}),
						h.circle.attrs({ cx: "211", cy: "53", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "54",
							x: "220",
							y: "50",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "211",
							y: "68",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "241",
							y: "68",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "271",
							y: "68",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.16s" }))
					.children(
						h.path.attrs({
							d: "M198,196 H315 Q322,196 322,203 V233 Q322,240 315,240 H198 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-3)",
							height: "43",
							width: "3",
							x: "198",
							y: "196.5",
						}),
						h.circle.attrs({ cx: "211", cy: "209", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "72",
							x: "220",
							y: "206",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "211",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "241",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "271",
							y: "224",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.24s" }))
					.children(
						h.path.attrs({
							d: "M376,86 H493 Q500,86 500,93 V123 Q500,130 493,130 H376 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-11)",
							height: "43",
							width: "3",
							x: "376",
							y: "86.5",
						}),
						h.circle.attrs({ cx: "389", cy: "99", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "48.6",
							x: "398",
							y: "96",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "389",
							y: "114",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "419",
							y: "114",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "449",
							y: "114",
						}),
					),
				h.g
					.class("sm-load-node")
					.attr("style", styleText({ animationDelay: "0.32s" }))
					.children(
						h.path.attrs({
							d: "M376,196 H493 Q500,196 500,203 V233 Q500,240 493,240 H376 Z",
							fill: "var(--card)",
							stroke: "var(--border)",
							"stroke-width": "1",
						}),
						h.rect.attrs({
							fill: "var(--service-13)",
							height: "43",
							width: "3",
							x: "376",
							y: "196.5",
						}),
						h.circle.attrs({ cx: "389", cy: "209", fill: "var(--severity-info)", r: "2.4" }),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "4.5",
							opacity: "0.32",
							rx: "2.25",
							width: "59.400000000000006",
							x: "398",
							y: "206",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "389",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "419",
							y: "224",
						}),
						h.rect.attrs({
							fill: "var(--muted-foreground)",
							height: "3",
							opacity: "0.18",
							rx: "1.5",
							width: "20",
							x: "449",
							y: "224",
						}),
					),
			),
		Eyebrow(h, { variant: "mono", as: "div" }, ["Mapping service connections…"]),
	)
