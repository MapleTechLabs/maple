// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A Code Review analytics card (Effect UI): a titled panel, its chart or list, and an optional footer. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { BAR_CHART_TOKENS } from "@maple/views/charts/bar-chart"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"

export const AnalyticsPanel = <M>(
	h: Html.H<M>,
	options: Readonly<{
		title: string
		control?: View.Content<M> | undefined
		footer?: View.Content<M> | undefined
	}>,
	children: ReadonlyArray<View.Content<M>>,
) =>
	Panel(h).children(
		PanelHeader(h, { title: options.title, action: options.control }),
		// With a footer, the footer takes a stretched card's spare height, so side-by-side cards keep
		// their charts and their lists on the same lines.
		PanelBody(h, options.footer === undefined ? "px-4 py-4" : "flex-none px-4 py-4").children(children),
		options.footer !== undefined && h.footer.class("flex-1 border-t px-4 py-4").children(options.footer),
	)

/** A chart's box, or "Nothing in this window" in its place. */
export const ChartFrame = <M>(h: Html.H<M>, isEmpty: boolean, chart: () => View.Content<M>) =>
	isEmpty
		? EmptyMessage(h, { dashed: true, className: "flex h-56 items-center justify-center" }).children(
				"Nothing in this window",
			)
		: h.div.class("h-56 w-full").children(chart())

/** The colour tokens the series names resolve to, plus the bar chart's own. */
export const seriesTokens = (names: ReadonlyArray<string>): ReadonlyArray<string> => [
	...new Set([...BAR_CHART_TOKENS, ...resolveSeriesColors(names).values()]),
]
