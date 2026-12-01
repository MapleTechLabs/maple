// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/metrics`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import { Effect, Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { MetricsTag } from "../../queries/metrics"

export const BrowseView = Schema.Literals(["grid", "table"])
export type BrowseView = typeof BrowseView.Type

export const MetricsBrowseMessage = UiSchema.TaggedEnum({
	ChangedSearchInput: { value: Schema.String },
	CompletedSearchDebounce: { generation: Schema.Number },
	ClickedClearSearch: {},
	/** The URL's search now: a new query or window starts the grid and table over. */
	ReadRoute: { href: Schema.String, q: Schema.String },
	PickedType: { value: Schema.String },
	ClickedView: { view: BrowseView },
	ClickedLoadMorePages: {},
	ClickedLoadMoreTable: {},
	ClickedMetricCard: { metricName: Schema.String, metricType: Schema.String },
	/** A list key over the table: J / K / arrows, Enter, Escape. */
	PressedListKey: { key: Schema.String },
	CompletedScrollFocusedRow: {},
	ClickedClearFilters: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: {},
	/** A sparkline's hover: the cards keep no interaction state. */
	HoveredSparkline: {},
})
export type MetricsBrowseMessage = typeof MetricsBrowseMessage.Type

/** The toolbar search's debounce. */
export const DebounceMetricsSearch = Command.make(
	"metrics/DebounceSearch",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(
			Effect.sleep(SEARCH_DEBOUNCE),
			MetricsBrowseMessage.CompletedSearchDebounce({ generation }),
		),
)

/** How long Reload shows its spinner. */
export const CompleteMetricsReloadSpin = Command.make(
	"metrics/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), MetricsBrowseMessage.CompletedReloadSpin({ version })),
)

/** Try again and Reload: every metrics read refetches. */
export class RefreshMetrics extends Command.Service<RefreshMetrics>()("metrics/Refresh", {
	invalidates: () => [MetricsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
