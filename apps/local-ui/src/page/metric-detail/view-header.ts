import { humanizeUnit } from "../../lib/units"
import { metricTypeBadge } from "@maple/views/ui/metric-type"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import { truncatedText } from "@maple/views/ui/truncated-text"
import type { Html, HtmlBuilder } from "foldkit/html"
import { refreshButton, timeRangeSelect } from "../kit/toolbar"
import type { MetricEntry } from "../../native/pages/metrics/catalog"
import { Message } from "./message"
import type { Model } from "./model"
import { hstack } from "@maple/views/ui/stack"

// The metric detail page's header row.

export const detailHeader = (
	h: HtmlBuilder<Message>,
	model: Model,
	options: Readonly<{ entry: MetricEntry | null; backLabel: string; range: string; hasNewData: boolean }>,
): Html => {
	const { entry } = options
	const unitLabel = entry === null ? "" : humanizeUnit(entry.metricUnit, entry.metricName)
	return hstack(
		h,
		{ align: "center", wrap: true, className: "shrink-0 gap-x-3 gap-y-2 border-b px-4 py-2" },
		[
			button(
				h,
				{
					variant: "ghost",
					size: "sm",
					className: "gap-1.5",
					attributes: [h.OnClick(Message.ClickedBack())],
				},
				[icon(h, "ArrowLeftIcon"), options.backLabel],
			),
			truncatedText(h, { text: model.metricName, mono: true, className: "text-xs" }),
			...(entry === null ? [] : [metricTypeBadge(h, entry.metricType)]),
			...(unitLabel
				? [
						badge(
							h,
							{
								variant: "outline",
								size: "xs",
								mono: true,
								attributes: entry === null ? [] : [h.Title(entry.metricUnit)],
							},
							[unitLabel],
						),
					]
				: []),
			hstack(h, { gap: "2", align: "center", className: "ml-auto" }, [
				refreshButton(h, {
					isSpinning: model.isRefreshing,
					hasNewData: options.hasNewData,
					onRefresh: Message.ClickedRefresh(),
				}),
				timeRangeSelect(h, options.range, (range) => Message.ChangedRange({ range })),
			]),
		],
	)
}
