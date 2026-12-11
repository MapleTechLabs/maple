// The add-to-dashboard dialog's state and widget: the explorer's query as a chart widget on an
// existing dashboard, or on a new one created with it.
import { TimeRangeSchema } from "@maple/domain/http"
import { resolveRelativeRangeToWarehouse } from "@maple/query-client"
import type { MetricsQueryDraftSchema, QueryComparisonSchema } from "@maple/query-model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { widgetUnitFromOtel } from "@maple/views/lib/otel-units"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import { Option, Schema } from "effect"
import { inferDisplayUnitForQuery } from "../dashboards/widget/drafts"
import { keepsMetricUnit } from "./detail-derive"

/** One write at a time; while one is out the dialog stays open, so its answer never navigates a dismissed one. */
export const Busy = Schema.Union([
	Schema.TaggedStruct("Idle", {}),
	Schema.TaggedStruct("Adding", { dashboardId: Schema.String }),
	Schema.TaggedStruct("Creating", {}),
])
export type Busy = typeof Busy.Type

export const AddToDashboard = Schema.Struct({
	open: Schema.Boolean,
	newName: Schema.String,
	busy: Busy,
	error: Schema.NullOr(Schema.Struct({ title: Schema.String, failure: LoadFailure })),
})
export type AddToDashboard = typeof AddToDashboard.Type

export const ADD_TO_DASHBOARD_CLOSED: AddToDashboard = {
	open: false,
	newName: "",
	busy: { _tag: "Idle" },
	error: null,
}

type TimeRange = typeof TimeRangeSchema.Type

const decodeTimeRange = Schema.decodeUnknownOption(TimeRangeSchema)

/** A hand-edited `timePreset` the resolver cannot read is dropped, so the explorer's fallback is saved. */
const readablePreset = (preset: string | undefined): string | undefined =>
	preset !== undefined && resolveRelativeRangeToWarehouse(preset, 0, "UTC") !== null ? preset : undefined

/** The explorer's window as a new dashboard's range: its absolute range when set, else its preset. */
export const explorerTimeRangeOf = (
	search: Readonly<{
		startTime?: string | undefined
		endTime?: string | undefined
		timePreset?: string | undefined
	}>,
	defaultPreset: string,
): TimeRange =>
	Option.getOrElse(
		decodeTimeRange({ type: "absolute", startTime: search.startTime, endTime: search.endTime }),
		() => ({ type: "relative", value: readablePreset(search.timePreset) ?? defaultPreset }),
	)

/** The declared OTel unit when the aggregation keeps it and the widget catalogue has it, else the inferred one. */
const displayUnitOf = (draft: typeof MetricsQueryDraftSchema.Type, declaredUnit: string) =>
	(keepsMetricUnit(draft.aggregation) ? widgetUnitFromOtel(declaredUnit, draft.metricName) : undefined) ??
	inferDisplayUnitForQuery(draft)

/** The chart widget with a fresh query id, never the explorer's own. */
export const widgetOf = (
	draft: typeof MetricsQueryDraftSchema.Type,
	declaredUnit: string,
	queryId: string,
	comparison?: typeof QueryComparisonSchema.Type,
) => {
	const unit = displayUnitOf(draft, declaredUnit)
	return {
		visualization: "chart" as const,
		dataSource: makeQueryDataSource({
			resultShape: "timeseries",
			queries: [{ ...draft, id: queryId }],
			comparison,
		}),
		display: {
			title: draft.metricName,
			chartId: "query-builder-area",
			...(unit === undefined ? undefined : { unit }),
		},
	}
}
