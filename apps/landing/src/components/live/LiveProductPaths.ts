// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import * as Chart from "@maple/views/kit/charts/Chart"
import { PathsChart } from "@maple/views/kit/charts/PathsChart"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { Typography } from "@maple/views/kit/Typography"
import { panelTitleStyles } from "@maple/views/ui/panel.styles"
import { Schema } from "effect"
import { makeIsland } from "../../effect-island/island"
import { PATHS, PATHS_ANCHOR, pathsTotal } from "./live-product-data"

// The dashboard's Product analytics paths over an invented signup week, drawn by the same
// `@maple/views` paths view the page uses. Hover a node to follow the people through it.

const LiveProductPathsProps = Schema.Struct({})

const LiveProductPathsModel = Schema.Struct({ chart: Chart.Model })

const LiveProductPathsMessage = UiSchema.TaggedEnum({
	GotChartMessage: { message: Chart.Message },
})

const LiveProductPathsRoot = Html.component({
	name: "LiveProductPaths",
	props: LiveProductPathsProps,
	model: LiveProductPathsModel,
	message: LiveProductPathsMessage,
}).make({
	init: () => ({ chart: Chart.init() }),
	update: {
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message).model }),
	},
	view: (h, model) =>
		h.div.class("live-frame").children(
			h.div
				.class("live-frame__head")
				.children(
					h.span("/product-analytics · paths · last 7 days"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			// The frame is set in mono for its head; the page inside reads in the product's face.
			h.div.class("bg-background p-3 font-sans text-foreground sm:p-5").children(
				Panel(h).children(
					PanelHeader(h, {
						divided: false,
						className: "px-3 pt-2.5",
						content: [
							// `PanelTitle` as a span: the blog's article styles restyle every `h3` inside it.
							h.span.class(panelTitleStyles).children(`What people did after ${PATHS_ANCHOR}`),
							Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
								`${formatNumber(pathsTotal)} people`,
							),
						],
					}),
					// The chart lays out once it has measured its box: the height holds it until then.
					PanelChartBody(h).children(
						PathsChart(h, {
							model: model.chart,
							onMessage: (message) => LiveProductPathsMessage.GotChartMessage({ message }),
							data: PATHS,
							className: "h-96",
							direction: "after",
						}),
					),
				),
			),
		),
})

export const LiveProductPaths = makeIsland({ component: LiveProductPathsRoot, Props: LiveProductPathsProps })
