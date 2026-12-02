// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html as EffectHtml } from "@effect/ui/html"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { nativeLabPage } from "../../native/lab"
import { widgetFrame } from "../../native/pages/dashboards/kit/tile-shell"
import type { WidgetDataState } from "../../page/dashboards/kit/data-state"
import { defineLab } from "../define"

// `/lab/promql-hints`: PromQL warnings on dashboard tiles (Effect UI): an empty tile with the
// nearest-name hint, a tile with data and a header warning. A metric's PromQL names and example
// query are on its page: `/lab/metric-exemplars`.

const Model = Schema.Struct({})
type Model = typeof Model.Type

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

const tile = <M>(h: EffectHtml.H<M>, title: string, state: WidgetDataState) =>
	h.div.class("h-56").children(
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
				loadingSkeleton: ChartSkeleton(h, "line"),
				configure: null,
			},
			() => [Typography(h, { size: "lg", weight: "semibold", numeric: true }).children("1,240 req/s")],
		),
	)

const PromqlHints = EffectHtml.component({
	name: "PromqlHintsLab",
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		h.div
			.class("min-h-screen bg-background p-6")
			.children(
				h.div
					.class("grid max-w-5xl grid-cols-3 gap-4")
					.children(Arr.map(TILES, ({ title, state }) => tile(h, title, state))),
			),
})

const page = nativeLabPage("promql-hints", PromqlHints, {})

export const lab = defineLab("PromQL hints", {
	Model,
	init: () => ({ model: {} }),
	update: (model: Model, _message: never) => ({ model }),
	view: (_model: Model, h: HtmlBuilder<never>): Html => page(h),
})
