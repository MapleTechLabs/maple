import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { getMetricAttributeValues } from "@maple/web-data/warehouse/metrics"
import { getResourceAttributeValues, getSpanAttributeValues } from "@maple/web-data/warehouse/traces"
import { Effect, Schema, Array as Arr } from "effect"

// The where fields' Commands and Mounts: the active key's values, and each textarea's caret.

const valuesOf = (response: { readonly data: ReadonlyArray<{ readonly attributeValue: string }> }) =>
	Arr.map(response.data, (row) => row.attributeValue)

/** One active key's values: span or resource attributes over the provider's window, or a metric's. */
export const WhereValuesRequest = Schema.Union([
	Schema.TaggedStruct("Span", {
		startTime: Schema.String,
		endTime: Schema.String,
		attributeKey: Schema.String,
	}),
	Schema.TaggedStruct("Resource", {
		startTime: Schema.String,
		endTime: Schema.String,
		attributeKey: Schema.String,
	}),
	Schema.TaggedStruct("Metric", {
		attributeKey: Schema.String,
		metricName: Schema.String,
		metricType: Schema.Literals(QUERY_BUILDER_METRIC_TYPES),
	}),
])

export type WhereValuesRequest = typeof WhereValuesRequest.Type

/** The values read for the key the caret is in. */
export const lookupWhereValues = (request: WhereValuesRequest) => {
	switch (request._tag) {
		case "Span":
			return Effect.map(getSpanAttributeValues({ data: { ...request } }), valuesOf)
		case "Resource":
			return Effect.map(getResourceAttributeValues({ data: { ...request } }), valuesOf)
		case "Metric":
			return Effect.map(getMetricAttributeValues({ data: { ...request } }), valuesOf)
	}
}
