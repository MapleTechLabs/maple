import type { MigrationMetricRecord } from "@maple/domain/migration/spec"
import { Array as Arr, Record as Rec } from "effect"
import { byResource, type GatewayRequest, type ImportOrigin, keyValues, nanosOf, SCOPE, toJson } from "./otlp"

const DELTA = 1

const toPoint = (record: MigrationMetricRecord) => {
	const time = String(nanosOf(record.time))
	return {
		// The spec has no start: a point stands for the time it names.
		startTimeUnixNano: time,
		timeUnixNano: time,
		asDouble: record.value,
		attributes: keyValues(record.attributes ?? {}),
	}
}

/** Points of one metric: the same name, kind and unit. */
const toMetric = (records: Arr.NonEmptyReadonlyArray<MigrationMetricRecord>) => {
	const { name, kind, unit } = records[0]
	const dataPoints = Arr.map(records, toPoint)
	return {
		name,
		unit,
		// A counter's value is what was added since the previous point, which is a delta sum.
		...(kind === "gauge"
			? { gauge: { dataPoints } }
			: { sum: { dataPoints, aggregationTemporality: DELTA, isMonotonic: true } }),
	}
}

export const metricsToOtlp = (
	records: ReadonlyArray<MigrationMetricRecord>,
	origin: ImportOrigin,
): GatewayRequest => ({
	path: "/v1/metrics",
	contentType: "application/json",
	records: records.length,
	body: toJson({
		resourceMetrics: Arr.map(byResource(records, origin), (group) => ({
			resource: group.resource,
			scopeMetrics: [
				{
					scope: SCOPE,
					metrics: Arr.map(
						Rec.values(
							Arr.groupBy(group.records, ({ kind, unit, name }) =>
								toJson([kind, unit ?? "", name]),
							),
						),
						toMetric,
					),
				},
			],
		})),
	}),
})
