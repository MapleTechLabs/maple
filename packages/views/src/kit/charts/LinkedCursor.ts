// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Schema } from "effect"
import { LinkedCursorMessage, linkedCursorStream } from "../../charts/linked-cursor"
import { Badge } from "../Display"
import { styleText } from "../style-text"

// The linked cursor (Effect UI), as `../../charts/linked-cursor`. Hovering one chart of a group
// paints a cursor at the same x ratio on every sibling; a drag across a time chart paints a band on
// each and reports the span. It stays a Mount on the group's container that writes CSS variables on
// the overlays: as shared state (an owner's `shares`) every pointer move would re-render each chart,
// and the canvas renderer rebuilds its scene when an ancestor's style or class changes. Only the
// finished drag reaches the Model, as `SelectedChartRange`.

export {
	type ChartRange,
	draggedRange,
	encodeLinkedReadout,
	labelLeft,
	LINKED_CURSOR_STYLE,
	LINKED_CURSOR_TIME_ATTR,
	LINKED_READOUT_ATTR,
	LINKED_READOUT_HOVER_LABEL,
	LINKED_READOUT_SUBLINE_ATTR,
	LINKED_READOUT_VALUE_ATTR,
	LINKED_ZOOM_CLASS,
	LinkedCursorMessage,
	type LinkedReadoutPoint,
	zoomLabel,
} from "../../charts/linked-cursor"

/** On the group's container: the cursor follows the pointer across every chart in it. */
export const MountLinkedCursor = Mount.makeStream("MountLinkedCursor", {}, (container: HTMLElement) =>
	linkedCursorStream(container, LinkedCursorMessage.CompletedMountLinkedCursor()),
)

/** `MountLinkedCursor` for a group whose charts zoom: a drag across one resolves `SelectedChartRange`. */
export const MountLinkedZoom = Mount.makeStream(
	"MountLinkedZoom",
	{ args: { timeZone: Schema.String } },
	(container: HTMLElement, { timeZone }) =>
		linkedCursorStream<LinkedCursorMessage>(container, LinkedCursorMessage.CompletedMountLinkedCursor(), {
			timeZone,
			selected: (range) => LinkedCursorMessage.SelectedChartRange(range),
		}),
)

/** The cursor line and the zoom band over one chart, positioned and shown by the group's Mount. */
export const LinkedCursorOverlay = <M>(h: Html.H<M>, chartId: string) =>
	h.div
		.attrs({
			"aria-hidden": "true",
			class: "pointer-events-none absolute z-10",
			"data-linked-cursor-overlay": chartId,
			style: styleText({ "container-type": "inline-size" }),
		})
		.children(
			h.div.attrs({
				"data-linked-cursor-line": "",
				class: "absolute inset-y-0 left-0 w-px bg-foreground-faint will-change-transform",
				style: styleText({
					opacity: "var(--linked-cursor-visible)",
					transform: "translateX(calc(var(--linked-cursor-ratio) * (100cqw - 1px)))",
				}),
			}),
			h.div.attrs({
				"data-linked-zoom-band": "",
				class: "absolute inset-y-0 border-x border-primary-a4 bg-primary-a2",
				style: styleText({
					left: "calc(var(--linked-zoom-start, 0) * 100cqw)",
					width: "calc((var(--linked-zoom-end, 0) - var(--linked-zoom-start, 0)) * 100cqw)",
					opacity: "var(--linked-zoom-visible, 0)",
				}),
			}),
			// Beside the band, not inside it: the Mount centres it on the band and keeps it in the plot.
			Badge(h, { className: "absolute top-1 left-0 max-w-none empty:hidden" }).attr(
				"data-linked-zoom-label",
				"",
			),
		)

/** One chart slot participating in a `MountLinkedCursor` / `MountLinkedZoom` group, with its overlay. */
export const LinkedChartSlot = <M>(h: Html.H<M>, chartId: string, child: View.Content<M>) =>
	h.div
		.attrs({ "data-linked-cursor-chart": chartId, class: "relative h-full min-h-0 w-full" })
		.children(child, LinkedCursorOverlay(h, chartId))
