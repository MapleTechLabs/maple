import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { getLogAttributeValues } from "@maple/web-data/warehouse/logs"
import { getMetricAttributeValues } from "@maple/web-data/warehouse/metrics"
import { getResourceAttributeValues, getSpanAttributeValues } from "@maple/web-data/warehouse/traces"
import { Effect, Option, Schema, Array as Arr } from "effect"

// The where fields' Commands and Mounts: the active key's values, and each textarea's caret.

const valuesOf = (response: { readonly data: ReadonlyArray<{ readonly attributeValue: string }> }) =>
	Arr.map(response.data, (row) => row.attributeValue)

/** One active key's values: span or resource attributes over the provider's window (a log's resources for a logs query), or a metric's. */
export const WhereValuesRequest = Schema.Union([
	Schema.TaggedStruct("Span", {
		startTime: Schema.String,
		endTime: Schema.String,
		attributeKey: Schema.String,
		/** `logs`: the key is a log record's, read from log records. A span's when absent. */
		source: Schema.optional(Schema.Literals(["traces", "logs"])),
	}),
	Schema.TaggedStruct("Resource", {
		startTime: Schema.String,
		endTime: Schema.String,
		attributeKey: Schema.String,
		/** The signal whose resources hold the key; traces when absent. */
		source: Schema.optional(Schema.Literals(["traces", "logs"])),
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
		case "Span": {
			const data = {
				startTime: request.startTime,
				endTime: request.endTime,
				attributeKey: request.attributeKey,
			}
			return Effect.map(
				request.source === "logs"
					? getLogAttributeValues({ data })
					: getSpanAttributeValues({ data }),
				valuesOf,
			)
		}
		case "Resource":
			return Effect.map(
				getResourceAttributeValues({
					data: {
						startTime: request.startTime,
						endTime: request.endTime,
						attributeKey: request.attributeKey,
						...Option.match(Option.fromUndefinedOr(request.source), {
							onNone: () => undefined,
							onSome: (source) => ({ source }),
						}),
					},
				}),
				valuesOf,
			)
		case "Metric":
			return Effect.map(getMetricAttributeValues({ data: { ...request } }), valuesOf)
	}
}
