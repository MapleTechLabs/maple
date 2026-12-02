import { cn } from "@maple/ui/lib/utils"
import { badge } from "@maple/views/ui/display"
import { button } from "@maple/views/ui/button"
import { serviceLabel } from "@maple/views/ui/service-label"
import type { Html, HtmlBuilder } from "foldkit/html"
import {
	refreshButton,
	timeRangeSelect,
	toolbar,
	toolbarSearch,
	toolbarStat,
	toolbarStats,
} from "../kit/toolbar"
import type { TraceFilters } from "../../native/pages/traces/filters"
import { Message } from "./message"
import type { Model } from "./model"
import { hstack } from "@maple/views/ui/stack"
import { typography, typographyClass } from "@maple/views/ui/typography"

// The traces list's toolbar and its span-scope banner.

const spanScopeBanner = (h: HtmlBuilder<Message>, filters: TraceFilters): Html =>
	hstack(h, { wrap: true, shrink: true, grow: true, className: "gap-x-2 gap-y-1 text-sm" }, [
		typography(h, { tone: "muted" }, ["Traces containing a span"]),
		...(filters.service
			? [
					typography(h, { tone: "muted" }, ["from"]),
					badge(h, { variant: "outline", className: typographyClass({ size: "xs" }) }, [
						serviceLabel(h, { serviceName: filters.service, dot: "sm", truncate: "none" }),
					]),
				]
			: []),
		...(filters.span
			? [
					typography(h, { tone: "muted" }, ["named"]),
					badge(
						h,
						{
							variant: "outline",
							mono: true,
							className: "max-w-64 truncate",
							attributes: [h.Title(filters.span)],
						},
						[filters.span],
					),
				]
			: []),
		button(h, { variant: "ghost", size: "xs", attributes: [h.OnClick(Message.ClickedExitSpanScope())] }, [
			"Root spans only",
		]),
	])

export const tracesToolbar = (
	h: HtmlBuilder<Message>,
	model: Model,
	filters: TraceFilters,
	options: Readonly<{ rowCount: number; hasNextPage: boolean; range: string; hasNewData: boolean }>,
): Html => {
	const spanScope = filters.scope === "spans"
	return toolbar(h, [
		spanScope ? spanScopeBanner(h, filters) : null,
		spanScope && filters.span
			? null
			: toolbarSearch(h, {
					id: "traces-search",
					value: model.search.text,
					placeholder: spanScope ? "Filter by any span name…" : "Filter by span name…",
					onInput: (text) => Message.ChangedSearch({ text }),
					onClear: Message.ClickedClearSearch(),
					className: "min-w-48 flex-1",
				}),
		toolbarStats(
			h,
			[
				toolbarStat(h, {
					value: options.rowCount,
					label: options.hasNextPage ? "traces+" : "traces",
				}),
				refreshButton(h, {
					isSpinning: model.isRefreshing,
					hasNewData: options.hasNewData,
					onRefresh: Message.ClickedRefresh(),
				}),
				timeRangeSelect(h, options.range, (range) => Message.ChangedRange({ range })),
			],
			cn("shrink-0"),
		),
	])
}
