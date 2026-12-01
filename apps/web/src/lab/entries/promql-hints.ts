import { Array as Arr, Effect, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { chartSkeleton } from "@maple/views/ui/chart-skeleton"
import { typography } from "@maple/views/ui/typography"
import type { WidgetDataState } from "../../page/dashboards/kit/data-state"
import { widgetFrame } from "../../page/dashboards/kit/tile-shell"
import { defineLabWithFlags } from "../define"

// `/lab/promql-hints`: PromQL warnings on dashboard tiles (an empty tile with the nearest-name hint,
// a tile with data and a header warning). A metric's PromQL names and example query are on its
// page: `/lab/metric-exemplars`.

const Model = Schema.Struct({})
type Model = typeof Model.Type

type Message = never

const flags = Effect.succeed<Model>({})

const HINT = 'no metric named "http_request_total" in the query window; did you mean "http_requests_total"?'

const TILES: ReadonlyArray<{ title: string; state: WidgetDataState }> = [
	{
		title: "Request rate (typo in the metric name)",
		state: {
			_tag: "Error",
			title: null,
			message: "No data in this window",
			kind: "empty",
			warnings: [HINT],
		},
	},
	{
		title: "Request rate (empty, no hint)",
		state: { _tag: "Error", title: null, message: "No data in this window", kind: "empty" },
	},
	{
		title: "Requests or a missing series",
		state: {
			_tag: "Ready",
			data: { _tag: "Value", value: 1240 },
			warnings: [
				'no metric named "checkout_total" in the query window; did you mean "checkouts_total"?',
			],
		},
	},
]

const tile = <M>(h: HtmlBuilder<M>, title: string, state: WidgetDataState): Html =>
	h.div(
		[h.Class("h-56")],
		[
			widgetFrame<M>(
				h,
				{
					widgetId: title,
					hasGrip: false,
					title,
					isEdit: false,
					menu: null,
					isMenuOpen: false,
					contentClassName: undefined,
					state,
					loadingSkeleton: chartSkeleton(h, "line"),
					configure: null,
				},
				() => [typography(h, { size: "lg", weight: "semibold", numeric: true }, ["1,240 req/s"])],
			),
		],
	)

const view = (_model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[h.Class("min-h-screen bg-background p-6")],
		[
			h.div(
				[h.Class("grid max-w-5xl grid-cols-3 gap-4")],
				Arr.map(TILES, ({ title, state }) => tile(h, title, state)),
			),
		],
	)

export const lab = defineLabWithFlags("PromQL hints", {
	Model,
	Flags: Model,
	flags,
	init: (input: Model) => ({ model: input }),
	update: (model: Model, _message: Message) => ({ model }),
	view,
})
