// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { Array as Arr, Schema } from "effect"
import { nativeLabPage } from "../../native/lab"
import { widgetShell } from "../../native/pages/dashboards/kit/tile-shell"

/** `MetricsGrid` handed no rows: each card says so over bare axes (the service-detail grid, empty). */
const EmptyMetricsGrid = Html.component({
	name: "EmptyMetricsGridLab",
	model: Schema.Struct({}),
	message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
	init: () => ({}),
	update: { Noop: ($) => $.model },
	view: (h) =>
		h.div
			.class("grid grid-cols-1 md:grid-cols-2 gap-3")
			.attr("data-metrics-grid", "")
			.children(
				Arr.map(["Latency", "Throughput", "Apdex", "Error rate"], (title) =>
					h.div.class("h-[240px] md:h-[280px]").children(
						widgetShell(
							h,
							{
								widgetId: title,
								hasGrip: false,
								title,
								isEdit: false,
								menu: null,
								isMenuOpen: false,
								contentClassName: undefined,
							},
							[ChartEmpty(h, { hint: "Try a wider time range" }, ["No data in this window"])],
						),
					),
				),
			),
})

export const emptyMetricsGrid = nativeLabPage("charts-empty-metrics-grid", EmptyMetricsGrid, {})
