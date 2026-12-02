import { ChartEnvFields } from "@maple/views/charts/chart-env"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { KeyedSchema } from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as ProfileFlamegraph from "@maple/views/profiles/profile-flamegraph"
import {
	GoldenSignalRow,
	OperationRow,
	Overview,
	SeriesPoint,
	ServiceProfile,
} from "../../native/pages/service-detail/fetch"

// The service detail page's data, as Schemas.

export {
	GoldenSignalRow,
	OperationRow,
	Overview,
	SeriesPoint,
	ServiceProfile,
} from "../../native/pages/service-detail/fetch"

export const Model = Schema.TaggedStruct("ServiceDetailPage", {
	serviceName: Schema.String,
	/** The time window's anchor, snapped to the minute; none until the clock is read. */
	maybeAnchorMs: Schema.Option(Schema.Number),
	/** The clock at the last read: relative times and `chartWindow`'s "now". */
	nowMs: Schema.Number,
	overview: KeyedSchema(Overview, LoadFailure),
	operations: KeyedSchema(Schema.Array(OperationRow), LoadFailure),
	timeseries: KeyedSchema(Schema.Array(SeriesPoint), LoadFailure),
	golden: KeyedSchema(Schema.Array(GoldenSignalRow), LoadFailure),
	profile: KeyedSchema(ServiceProfile, LoadFailure),
	flamegraph: ProfileFlamegraph.Model,
	overviewUpdatedAtMs: Schema.Number,
	isRefreshing: Schema.Boolean,
	...ChartEnvFields,
	charts: Schema.Record(Schema.String, Chart.Model),
})
export type Model = typeof Model.Type
