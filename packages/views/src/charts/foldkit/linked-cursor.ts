import { Schema } from "effect"
import { Mount } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "../../ui/display"
import { LinkedCursorMessage, linkedCursorStream } from "../linked-cursor"

// The Foldkit Mounts and overlay, for the Foldkit labs and `page/*` modules that still issue them; native code uses `kit/charts/LinkedCursor`. Goes with them.

/** `linkedCursorStream` as a Mount resolving `CompletedMountLinkedCursor`. */
export const MountLinkedCursor = /* @__PURE__ */ Mount.defineStream("MountLinkedCursor", {
	messages: [LinkedCursorMessage.cases.CompletedMountLinkedCursor],
	execute: ({ element }) => linkedCursorStream(element, LinkedCursorMessage.CompletedMountLinkedCursor()),
})

/** `MountLinkedCursor` for a group whose charts zoom: a drag across one resolves `SelectedChartRange`. */
export const MountLinkedZoom = /* @__PURE__ */ Mount.defineStream("MountLinkedZoom", {
	args: { timeZone: Schema.String },
	messages: [
		LinkedCursorMessage.cases.CompletedMountLinkedCursor,
		LinkedCursorMessage.cases.SelectedChartRange,
	],
	execute: ({ element, timeZone }) =>
		linkedCursorStream<LinkedCursorMessage>(element, LinkedCursorMessage.CompletedMountLinkedCursor(), {
			timeZone,
			selected: (range) => LinkedCursorMessage.SelectedChartRange(range),
		}),
})

/** The linked cursor overlay: the cursor line and the zoom band, positioned and shown by the Mount. */
export const linkedCursorOverlay = <M>(h: HtmlBuilder<M>, chartId: string): Html =>
	h.div(
		[
			h.AriaHidden(true),
			h.Class("pointer-events-none absolute"),
			h.DataAttribute("linked-cursor-overlay", chartId),
			h.Style({ "container-type": "inline-size" }),
		],
		[
			h.div([
				h.DataAttribute("linked-cursor-line", ""),
				h.Class("absolute inset-y-0 left-0 w-px bg-foreground-faint will-change-transform"),
				h.Style({
					opacity: "var(--linked-cursor-visible)",
					transform: "translateX(calc(var(--linked-cursor-ratio) * (100cqw - 1px)))",
				}),
			]),
			h.div(
				[
					h.DataAttribute("linked-zoom-band", ""),
					h.Class("absolute inset-y-0 border-x border-primary-a4 bg-primary-a2"),
					h.Style({
						left: "calc(var(--linked-zoom-start, 0) * 100cqw)",
						width: "calc((var(--linked-zoom-end, 0) - var(--linked-zoom-start, 0)) * 100cqw)",
						opacity: "var(--linked-zoom-visible, 0)",
					}),
				],
				[],
			),
			// Beside the band, not inside it: the Mount centres it on the band and keeps it in the plot.
			badge(
				h,
				{
					className: "absolute top-1 left-0 max-w-none empty:hidden",
					attributes: [h.DataAttribute("linked-zoom-label", "")],
				},
				[],
			),
		],
	)
