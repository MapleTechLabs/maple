import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { emptyMessage } from "@maple/views/ui/empty"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { depthControls } from "../depth-controls"
import { type Model } from "./model"
import { Message } from "./model"
import { spanRow } from "./row"
import { flatTreeOf } from "../../waterfall/tree"
import { KEYS_ATTRIBUTE, SELECTED_ATTRIBUTE } from "../../waterfall/virtualize"
import { VirtualizeWaterfall } from "./virtualize"
import { Array as Arr } from "effect"
import { hstack, vstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"

// The Waterfall tab's body.

/** Nothing comes from the page but the Model: the selection lives in it too. */
export type ViewInputs = Readonly<Record<string, never>>

const header = (h: HtmlBuilder<Message>, shown: number, total: number): Html =>
	hstack(
		h,
		{
			align: "center",
			className:
				"@container/row shrink-0 border-b bg-surface-sunken px-2 py-1.5 text-xs font-medium text-muted-foreground",
		},
		[
			hstack(h, { gap: "2", align: "center", shrink: true, grow: true, className: "overflow-hidden" }, [
				depthControls(h, {
					onCollapseOneLevel: Message.ClickedCollapseOneLevel(),
					onExpandOneLevel: Message.ClickedExpandOneLevel(),
					onCollapseAll: Message.ClickedCollapseAll(),
					onExpandAll: Message.ClickedExpandAll(),
					triggerIds: [
						"waterfall-depth-0",
						"waterfall-depth-1",
						"waterfall-depth-2",
						"waterfall-depth-3",
					],
				}),
				...(shown < total
					? [
							typography(
								h,
								{ size: "3xs", weight: "normal", numeric: true, className: "shrink-0" },
								[
									String(shown),
									" of ",
									String(total),
									h.span([h.Class("hidden @min-[420px]/row:inline")], [" spans"]),
								],
							),
						]
					: []),
			]),
			hstack(h, { gap: "2", align: "center", className: "shrink-0 ml-2" }, [
				eyebrow(h, { className: "hidden w-48 @min-[560px]/row:block" }, ["Timeline"]),
				eyebrow(h, { className: "w-16 text-right" }, ["Duration"]),
				eyebrow(h, { className: "w-14 text-center" }, ["Status"]),
			]),
		],
	)

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, ViewInputs>((model, _inputs, h) => {
	if (model.rootSpans.length === 0) {
		return emptyMessage(h, { bordered: true, className: "p-8" }, ["No spans found for this trace"])
	}
	const { rows: flat, expanded, keys } = flatTreeOf(model.rootSpans, model.expanded)
	return vstack(h, { className: "h-full overflow-hidden rounded-md border" }, [
		header(h, flat.length, model.totalSpanCount),
		h.div(
			[
				h.Class("flex-1 min-h-0 overflow-auto"),
				h.DataAttribute(KEYS_ATTRIBUTE, keys),
				h.DataAttribute(SELECTED_ATTRIBUTE, model.selectedSpanId ?? ""),
				h.OnMount(VirtualizeWaterfall()),
			],
			[
				h.div(
					[h.Style({ height: `${model.totalSize}px`, position: "relative", width: "100%" })],
					Arr.flatMap(model.virtualRows, (item) => {
						const row = flat[item.index]
						return row === undefined
							? []
							: [
									h.div(
										[
											h.Key(row.node.spanId),
											h.DataAttribute("index", String(item.index)),
											h.Style({
												position: "absolute",
												top: "0px",
												left: "0px",
												width: "100%",
												transform: `translateY(${item.start}px)`,
											}),
										],
										[
											spanRow(h, row, {
												totalDurationMs: model.totalDurationMs,
												traceStartTime: model.traceStartTime,
												isExpanded: expanded.has(row.node.spanId),
												isSelected: model.selectedSpanId === row.node.spanId,
											}),
										],
									),
								]
					}),
				),
			],
		),
	])
})
