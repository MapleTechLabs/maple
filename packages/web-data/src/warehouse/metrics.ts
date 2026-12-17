import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { Clock, Effect, Schema, Array as Arr } from "effect"
import { ListMetricsRequest, MetricName, MetricsSummaryRequest, ServiceName } from "@maple/domain/http"
import { metricTemporalities, type MetricTemporality } from "@maple/domain/tinybird/metric-temporality"
import { MapleInternalHttp } from "./warehouse-services"
import {
	WarehouseDateTimeString,
	decodeInput,
	executeQueryEngine,
	extractAttributeValues,
	runWarehouseQuery,
	wireString,
} from "./effect-utils"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { default24hTimeRange as defaultTimeRange } from "./timeseries-utils"

const MetricTypeSchema = Schema.Literals(QUERY_BUILDER_METRIC_TYPES)

const ListMetricsInputSchema = Schema.Struct({
	limit: Schema.optional(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)),
	),
	offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	service: Schema.optional(ServiceName),
	metricType: Schema.optional(MetricTypeSchema),
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	search: Schema.optional(Schema.String),
	exactName: Schema.optional(Schema.String),
})

export type ListMetricsInput = (typeof ListMetricsInputSchema)["Encoded"]

export interface Metric {
	metricName: string
	metricType: string
	serviceName: string
	metricDescription: string
	metricUnit: string
	dataPointCount: number
	firstSeen: string
	lastSeen: string
	isMonotonic: boolean
	/** The temporalities the catalog names in range: none for a gauge or hours from before the column. */
	temporalities: ReadonlyArray<MetricTemporality>
}

function transformMetric(raw: Record<string, unknown>): Metric {
	return {
		metricName: wireString(raw.metricName),
		metricType: wireString(raw.metricType),
		serviceName: wireString(raw.serviceName),
		metricDescription: wireString(raw.metricDescription),
		metricUnit: wireString(raw.metricUnit),
		dataPointCount: Number(raw.dataPointCount ?? 0),
		firstSeen: wireString(raw.firstSeen),
		lastSeen: wireString(raw.lastSeen),
		isMonotonic: Boolean(raw.isMonotonic),
		temporalities: metricTemporalities(Number(raw.temporalities ?? 0)),
	}
}

export function listMetrics({ data }: { data: ListMetricsInput }) {
	return listMetricsEffect({ data })
}

const listMetricsEffect = Effect.fn("QueryEngine.listMetrics")(function* ({
	data,
}: {
	data: ListMetricsInput
}) {
	const input = yield* decodeInput(ListMetricsInputSchema, data ?? {}, "listMetrics")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)

	const result = yield* runWarehouseQuery("listMetrics", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.listMetrics({
				payload: new ListMetricsRequest({
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
					limit: input.limit,
					offset: input.offset,
					service: input.service,
					metricType: input.metricType,
					search: input.search,
					exactName: input.exactName,
				}),
			})
		}),
	)

	return {
		data: Arr.map(result.data, transformMetric),
	}
})

const GetMetricSparklinesInputSchema = Schema.Struct({
	metricType: MetricTypeSchema,
	// The runtime rejects requests with more than 50 names.
	metricNames: Schema.Array(MetricName),
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	bucketSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
})

export type GetMetricSparklinesInput = (typeof GetMetricSparklinesInputSchema)["Encoded"]

export interface MetricSparklinePoint {
	bucket: string
	avgValue: number
	sumValue: number
	dataPointCount: number
}

export function getMetricSparklines({ data }: { data: GetMetricSparklinesInput }) {
	return getMetricSparklinesEffect({ data })
}

const getMetricSparklinesEffect = Effect.fn("QueryEngine.getMetricSparklines")(function* ({
	data,
}: {
	data: GetMetricSparklinesInput
}) {
	const input = yield* decodeInput(GetMetricSparklinesInputSchema, data, "getMetricSparklines")

	if (input.metricNames.length === 0) {
		return { data: [] as Array<{ metricName: string; points: MetricSparklinePoint[] }> }
	}

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const response = yield* executeQueryEngine(
		"queryEngine.getMetricSparklines",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: {
				kind: "sparklines" as const,
				source: "metrics" as const,
				metricType: input.metricType,
				metricNames: input.metricNames,
				bucketSeconds: input.bucketSeconds,
			},
		}),
	)

	const result = response.result
	if (result.kind !== "sparklines") return { data: [] }

	return {
		data: Arr.map(result.data, (series) => ({
			metricName: series.metricName,
			points: Arr.map(series.points, (point) => ({
				bucket: point.bucket,
				avgValue: point.avgValue,
				sumValue: point.sumValue,
				dataPointCount: point.dataPointCount,
			})),
		})),
	}
})

const GetMetricsSummaryInputSchema = Schema.Struct({
	service: Schema.optional(ServiceName),
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
})

export type GetMetricsSummaryInput = (typeof GetMetricsSummaryInputSchema)["Encoded"]

export function getMetricsSummary({ data }: { data: GetMetricsSummaryInput }) {
	return getMetricsSummaryEffect({ data })
}

const getMetricsSummaryEffect = Effect.fn("QueryEngine.getMetricsSummary")(function* ({
	data,
}: {
	data: GetMetricsSummaryInput
}) {
	const input = yield* decodeInput(GetMetricsSummaryInputSchema, data ?? {}, "getMetricsSummary")

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const result = yield* runWarehouseQuery("metricsSummary", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.metricsSummary({
				payload: new MetricsSummaryRequest({
					startTime: input.startTime ?? fallback.startTime,
					endTime: input.endTime ?? fallback.endTime,
					service: input.service,
				}),
			})
		}),
	)

	return {
		data: Arr.map(result.data, (raw) => ({
			metricType: raw.metricType,
			metricCount: raw.metricCount,
			dataPointCount: raw.dataPointCount,
		})),
	}
})

const GetMetricAttributeKeysInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	metricName: Schema.optional(Schema.String),
	metricType: Schema.optional(MetricTypeSchema),
	/** `resource` lists the metric's ResourceAttributes keys instead of its data-point keys. */
	scope: Schema.optional(Schema.Literals(["metric", "resource"])),
})

export type GetMetricAttributeKeysInput = typeof GetMetricAttributeKeysInputSchema.Type

export function getMetricAttributeKeys({ data }: { data: GetMetricAttributeKeysInput }) {
	return getMetricAttributeKeysEffect({ data })
}

const getMetricAttributeKeysEffect = Effect.fn("QueryEngine.getMetricAttributeKeys")(function* ({
	data,
}: {
	data: GetMetricAttributeKeysInput
}) {
	const input = yield* decodeInput(GetMetricAttributeKeysInputSchema, data ?? {}, "getMetricAttributeKeys")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const request = new QueryEngineExecuteRequest({
		startTime: input.startTime ?? fallback.startTime,
		endTime: input.endTime ?? fallback.endTime,
		query: {
			kind: "attributeKeys" as const,
			source: "metrics" as const,
			metricName: input.metricName,
			metricType: input.metricType,
			...(input.scope === "resource" ? { scope: "resource" as const } : undefined),
		},
	})
	const response = yield* executeQueryEngine("queryEngine.getMetricAttributeKeys", request)
	const result = response.result
	if (result.kind !== "attributeKeys") return { data: [] }

	return {
		data: Arr.map(result.data, (row) => ({
			attributeKey: row.key,
			usageCount: Number(row.count),
		})),
	}
})

const GetMetricScopesInputSchema = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	metricName: Schema.String,
	metricType: MetricTypeSchema,
})

export type GetMetricScopesInput = typeof GetMetricScopesInputSchema.Type

/** The instrumentation scopes (library name and version) that emitted a metric over the window. */
export const getMetricScopes = Effect.fn("QueryEngine.getMetricScopes")(function* ({
	data,
}: {
	data: GetMetricScopesInput
}) {
	const input = yield* decodeInput(GetMetricScopesInputSchema, data, "getMetricScopes")
	const response = yield* executeQueryEngine(
		"queryEngine.getMetricScopes",
		new QueryEngineExecuteRequest({
			startTime: input.startTime,
			endTime: input.endTime,
			query: {
				kind: "metricScopes" as const,
				source: "metrics" as const,
				metricName: input.metricName,
				metricType: input.metricType,
			},
		}),
	)
	const result = response.result
	return result.kind === "metricScopes" ? result.data : []
})

const GetMetricAttributeValuesInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	attributeKey: Schema.String,
	metricName: Schema.optional(Schema.String),
	metricNames: Schema.optional(Schema.Array(Schema.String)),
	metricType: Schema.optional(MetricTypeSchema),
	scope: Schema.optional(Schema.Literals(["metric", "resource"])),
})

export type GetMetricAttributeValuesInput = typeof GetMetricAttributeValuesInputSchema.Type

export function getMetricAttributeValues({ data }: { data: GetMetricAttributeValuesInput }) {
	return getMetricAttributeValuesEffect({ data })
}

const getMetricAttributeValuesEffect = Effect.fn("QueryEngine.getMetricAttributeValues")(function* ({
	data,
}: {
	data: GetMetricAttributeValuesInput
}) {
	const input = yield* decodeInput(
		GetMetricAttributeValuesInputSchema,
		data ?? {},
		"getMetricAttributeValues",
	)

	yield* Effect.annotateCurrentSpan("attributeKey", input.attributeKey)

	if (!input.attributeKey) {
		return { data: [] }
	}

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const response = yield* executeQueryEngine(
		"queryEngine.getMetricAttributeValues",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: {
				kind: "attributeValues" as const,
				source: "metrics" as const,
				scope: input.scope ?? "metric",
				attributeKey: input.attributeKey,
				metricName: input.metricName,
				metricNames: input.metricNames,
				metricType: input.metricType,
			},
		}),
	)

	return {
		data: Arr.map(extractAttributeValues(response), (row) => ({
			attributeValue: row.value,
			usageCount: Number(row.count),
		})),
	}
})

const GetPromqlLabelValuesInputSchema = Schema.Struct({
	startTime: WarehouseDateTimeString,
	endTime: WarehouseDateTimeString,
	label: Schema.String,
	match: Schema.optional(Schema.String),
})

export type GetPromqlLabelValuesInput = typeof GetPromqlLabelValuesInputSchema.Type

/** A Prometheus label's values through PromQL discovery, as the panels read them. */
export const getPromqlLabelValues = Effect.fn("QueryEngine.getPromqlLabelValues")(function* ({
	data,
}: {
	data: GetPromqlLabelValuesInput
}) {
	const input = yield* decodeInput(GetPromqlLabelValuesInputSchema, data, "getPromqlLabelValues")
	const response = yield* executeQueryEngine(
		"queryEngine.getPromqlLabelValues",
		new QueryEngineExecuteRequest({
			startTime: input.startTime,
			endTime: input.endTime,
			query: {
				kind: "promqlLabelValues",
				source: "metrics",
				label: input.label,
				...(input.match === undefined ? undefined : { match: input.match }),
			},
		}),
	)
	return { data: Arr.map(extractAttributeValues(response), (row) => row.value) }
})
