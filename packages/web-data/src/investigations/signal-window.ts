import type { V2Investigation } from "@maple/domain/http/v2"
import { formatWarehouseDateTime } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"
import * as Num from "effect/Number"

const BUCKETS = 32

export interface SignalWindow {
	readonly startTime: string
	readonly endTime: string
	readonly bucketSeconds: number
	readonly label: string | null
}

/** `resolveWindow`: the incident's window, or the run's; both ends real instants. */
export const signalWindowOf = (investigation: V2Investigation): SignalWindow | null => {
	const { snapshot } = investigation
	const startMs = toEpochMs(snapshot.incidentStartedAt ?? investigation.created_at)
	const endAt =
		snapshot.incidentEndedAt ??
		investigation.diagnosed_at ??
		(investigation.status === "investigating" ? null : investigation.updated_at)
	if (!endAt) return null
	const endMs = toEpochMs(endAt)
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null
	const seconds = Num.divideUnsafe(Num.subtract(endMs, startMs), 1000)
	return {
		startTime: formatWarehouseDateTime(startMs),
		endTime: formatWarehouseDateTime(endMs),
		bucketSeconds: Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(seconds, BUCKETS), 0)),
		label:
			seconds >= 60
				? `${Num.round(Num.divideUnsafe(seconds, 60), 0)}m window`
				: `${Num.round(seconds, 0)}s window`,
	}
}
