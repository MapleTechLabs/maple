// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import "./empty-state.css"
import type { Html } from "effect/ui/html"
import { presenceOf, type SignalPresenceData } from "@maple/views/data/signal-presence"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { PageDocsLink, SignalEmptyState } from "../../kit/SignalEmptyState"

// The service map's empty state (Effect UI), as `page/service-map/view-empty`: the dotted grid and
// a faint ghost graph over the presence-aware empty copy. The flowing link's keyframes are in
// `empty-state.css`: Effect UI has no `<style>` element to draw them in the SVG as Foldkit did.

const ghostNode = <M>(h: Html.H<M>, x: number, y: number, color: string) =>
	h.g(
		h.rect.attrs({
			x: String(x),
			y: String(y),
			width: "72",
			height: "30",
			rx: "7",
			fill: color,
			"fill-opacity": "0.16",
			stroke: color,
			"stroke-opacity": "0.5",
			"stroke-width": "1.25",
		}),
		h.circle.attrs({
			cx: String(Num.sum(x, 13)),
			cy: String(Num.sum(y, 15)),
			r: "3",
			fill: color,
			"fill-opacity": "0.9",
		}),
		h.rect.attrs({
			x: String(Num.sum(x, 22)),
			y: String(Num.sum(y, 10)),
			width: "36",
			height: "3",
			rx: "1.5",
			fill: color,
			"fill-opacity": "0.34",
		}),
		h.rect.attrs({
			x: String(Num.sum(x, 22)),
			y: String(Num.sum(y, 17)),
			width: "22",
			height: "3",
			rx: "1.5",
			fill: color,
			"fill-opacity": "0.2",
		}),
	)

const MASK_GRID = "radial-gradient(ellipse 75% 72% at 50% 50%, transparent 26%, black 82%)"
const MASK_GRAPH = "radial-gradient(ellipse 62% 78% at 50% 50%, black 52%, transparent 100%)"

const ghostGraph = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			"aria-hidden": "true",
			class: "pointer-events-none mb-1 w-[min(440px,76vw)] text-muted-foreground",
			fill: "none",
			style: styleText({ "mask-image": MASK_GRAPH, "-webkit-mask-image": MASK_GRAPH }),
			viewBox: "0 0 460 178",
		})
		.children(
			h.g
				.attrs({
					stroke: "currentColor",
					"stroke-dasharray": "4 4",
					"stroke-opacity": "0.3",
					"stroke-width": "1.25",
				})
				.children(
					h.path.attr("d", "M108 49 C 150 40, 162 30, 194 27"),
					h.path.class("sm-empty-flow").attr("d", "M108 49 C 150 66, 162 122, 194 131"),
					h.path.attr("d", "M266 27 C 312 34, 322 72, 352 79"),
					h.path.attr("d", "M266 131 C 312 122, 322 86, 352 79"),
				),
			ghostNode(h, 36, 34, "var(--service-1)"),
			ghostNode(h, 194, 12, "var(--service-2)"),
			ghostNode(h, 194, 116, "var(--service-3)"),
			ghostNode(h, 352, 64, "var(--service-5)"),
		)

export type EmptyStateInputs = Readonly<{
	presence: SignalPresenceData
	nowMs: number
	timeZone: string
}>

/** Traces arriving with no edges means context is not propagated; no traces means setup. */
const message = <M>(h: Html.H<M>, inputs: EmptyStateInputs) => {
	const presence = presenceOf(inputs.presence, "traces")
	if (presence.status === "present")
		return Empty(h, "flex-none bg-transparent py-0").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "NetworkNodesIcon", { size: 18 })),
				EmptyTitle(h).children("No service calls in this window"),
				EmptyDescription(h).children(
					"Traces are arriving, but no service calls another one yet. Propagate trace context on outgoing HTTP calls so both sides share a trace.",
				),
			),
			EmptyContent(h).children(PageDocsLink(h, "serviceMap")),
		)
	return SignalEmptyState(h, {
		signal: "traces",
		presence,
		nowMs: inputs.nowMs,
		timeZone: inputs.timeZone,
		noun: "service calls",
		purpose: "See which services call each other, drawn from the spans they send.",
		guideDocs: "serviceMap",
		className: "flex-none bg-transparent py-0",
	})
}

/** The empty canvas: a skeleton until the page-init presence read settles. */
export const ServiceMapEmptyState = <M>(h: Html.H<M>, inputs: EmptyStateInputs) =>
	HStack(h, { align: "center", justify: "center", className: "relative h-full overflow-hidden" }).children(
		h.div.attrs({
			"aria-hidden": "true",
			class: "pointer-events-none absolute inset-0 opacity-70",
			style: styleText({
				"background-image": "radial-gradient(circle, var(--border) 1px, transparent 1px)",
				"background-size": "16px 16px",
				"mask-image": MASK_GRID,
				"-webkit-mask-image": MASK_GRID,
			}),
		}),
		VStack(h, {
			align: "center",
			className:
				"relative z-10 motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:[animation-duration:300ms]",
		}).children(ghostGraph(h), message(h, inputs)),
	)
