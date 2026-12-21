// The Google Cloud integration page's numbers at a glance, cut from reads Maple already makes:
// the log volume chart's query, the Infrastructure fleet and the resource inventory. Pure.
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import { toIsoBucket } from "@maple/web-data/warehouse/timeseries-utils"
import { Number as Num, Array as Arr, Record as Rec } from "effect"

const HOUR_MS = 3_600_000

const ERROR_SEVERITY = /^(err|crit|alert|emerg|fatal)/i

const WARNING_SEVERITY = /^warn/i

/**
 * Forwarded log entries over the window, from the read's rows by hour and severity: the total, how
 * many are errors or worse and how many warnings, and the entries per hour, oldest first. The read
 * returns only hours that have entries and drops a partial first hour, so the window starts at its
 * first full hour and an hour without a row counts zero.
 */
export function gcpLogVolume(
	points: ReadonlyArray<{ readonly bucket: string; readonly series: Readonly<Record<string, number>> }>,
	startMs: number,
	endMs: number,
): {
	readonly total: number
	readonly errors: number
	readonly warnings: number
	readonly hourly: ReadonlyArray<number>
} {
	const first = Num.multiply(Math.ceil(Num.divideUnsafe(startMs, HOUR_MS)), HOUR_MS)
	const hourly = Array.from(
		{
			length: Num.ReducerMax.combine(
				1,
				Num.increment(Math.floor(Num.divideUnsafe(Num.subtract(endMs, first), HOUR_MS))),
			),
		},
		() => 0,
	)
	let errors = 0
	let warnings = 0
	for (const point of points) {
		const hour = Math.floor(
			Num.divideUnsafe(Num.subtract(parseWarehouseDateTime(toIsoBucket(point.bucket)), first), HOUR_MS),
		)
		if (hour < 0 || hour >= hourly.length) continue
		for (const [severity, entries] of Rec.toEntries(point.series)) {
			hourly[hour] = Num.sum(hourly[hour] ?? 0, entries)
			if (ERROR_SEVERITY.test(severity)) errors = Num.sum(errors, entries)
			else if (WARNING_SEVERITY.test(severity)) warnings = Num.sum(warnings, entries)
		}
	}
	return { total: Arr.reduce(hourly, 0, (sum, entries) => Num.sum(sum, entries)), errors, warnings, hourly }
}

/** The services with a workload that reported in the window, most workloads first. */
export const gcpWorkloadCounts = (
	fleet: ReadonlyArray<{
		readonly service: GcpInfraServiceId
		readonly workloads: ReadonlyArray<unknown>
	}>,
): ReadonlyArray<{ readonly service: GcpInfraServiceId; readonly count: number }> =>
	Arr.filter(
		Arr.map(fleet, ({ service, workloads }) => ({ service, count: workloads.length })),
		({ count }) => count > 0,
	).sort((a, b) => Num.subtract(b.count, a.count))
