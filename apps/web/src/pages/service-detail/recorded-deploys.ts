import type { V2Deployment } from "@maple/domain/http/v2"
import { parseWarehouseDateTime } from "@maple/query-client"
import { Array as Arr, Order } from "effect"
import type { CommitMarker } from "../../kit/service-metrics/marker-layout"
import type { TimeWindow } from "../../data/time-range"

export function serviceRecords(
	records: readonly V2Deployment[],
	service: string,
	window: TimeWindow | null,
	environments: readonly string[] | undefined,
) {
	if (!window) return []
	const start = parseWarehouseDateTime(window.startTime)
	const end = parseWarehouseDateTime(window.endTime)
	return Arr.filter(records, (d) => {
		const at = parseWarehouseDateTime(d.started_at ?? d.finished_at)
		return (
			at >= start &&
			at <= end &&
			d.services.includes(service) &&
			(!environments || (d.environment !== null && environments.includes(d.environment)))
		)
	})
}

/** Mark the run itself even if no new SHA served. Keep traffic sightings separate since the
 * stack can fail and a component can be deployed from a different revision. */
export function recordedMarkers(
	records: readonly V2Deployment[],
	inferred: readonly CommitMarker[],
): readonly CommitMarker[] {
	if (records.length === 0) return inferred
	const byTime = new Map(Arr.map(inferred, (m) => [parseWarehouseDateTime(m.bucket), m] as const))
	for (const d of records) {
		const bucket = d.started_at ?? d.finished_at
		const ms = parseWarehouseDateTime(bucket)
		const previous = byTime.get(ms)
		const label = d.stack + "/" + d.stage + (d.outcome === "failed" ? " · failed" : "")
		byTime.set(ms, {
			bucket,
			label:
				previous && Arr.some(previous.attempts ?? [], (a) => a.outcome === "failed")
					? previous.label
					: label,
			commits: previous?.commits ?? [],
			attempts: [
				...(previous?.attempts ?? []),
				{
					id: d.id,
					stack: d.stack,
					stage: d.stage,
					outcome: d.outcome,
					release: d.release,
					at: bucket,
				},
			],
		})
	}
	return Arr.sort(
		[...byTime.values()],
		Order.mapInput(Order.Number, (m: CommitMarker) => parseWarehouseDateTime(m.bucket)),
	)
}
