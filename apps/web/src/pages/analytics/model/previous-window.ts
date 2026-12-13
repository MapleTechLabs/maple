import * as Num from "effect/Number"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-client"

/**
 * The window immediately before this one, of the same length: the baseline the
 * deltas are measured against. "Last 7 days" compares against the 7 days before it.
 */
export function previousWindow(startTime: string, endTime: string) {
	const start = parseWarehouseDateTime(startTime)
	const end = parseWarehouseDateTime(endTime)
	const span = Num.subtract(end, start)
	return {
		startTime: formatWarehouseDateTime(Num.subtract(start, span)),
		endTime: startTime,
	}
}
