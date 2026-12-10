import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { Effect, Schema, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { LoadFailure } from "@maple/views/data/load-failure"
import { currentWindow } from "../../../data/time-range"
import { isOwnService } from "../../../kit/own-services"

// The last screen, "You're live": what the org's own first day of data already shows, read once.

/** The busiest finding per surface, from the last 24 hours of services. */
export const LiveFindings = Schema.Struct({
	serviceCount: Schema.Number,
	/** Services the org runs itself: not onboarding's test trace, nor a seeded demo one. */
	ownServiceCount: Schema.Number,
	slowest: Schema.NullOr(Schema.Struct({ serviceName: Schema.String, p95LatencyMs: Schema.Number })),
	mostErrors: Schema.NullOr(Schema.Struct({ serviceName: Schema.String, errorRate: Schema.Number })),
})

export type LiveFindings = typeof LiveFindings.Type

export const LiveData = AsyncData.Schema(LiveFindings, LoadFailure)

export type LiveData = typeof LiveData.schema.Type

type ServiceRow = Readonly<{ serviceName: string; p95LatencyMs: number; errorRate: number }>

/** The slowest service by p95 and the one failing most often; a service with no errors is not "most errors". */
export const findingsOf = (rows: ReadonlyArray<ServiceRow>): LiveFindings => {
	const ownRows = Arr.filter(rows, (row) => isOwnService(row.serviceName))
	const slowest = Arr.reduce<ServiceRow, ServiceRow | null>(ownRows, null, (best, row) =>
		best === null || row.p95LatencyMs > best.p95LatencyMs ? row : best,
	)
	const failing = Arr.reduce<ServiceRow, ServiceRow | null>(
		Arr.filter(ownRows, (row) => row.errorRate > 0),
		null,
		(worst, row) => (worst === null || row.errorRate > worst.errorRate ? row : worst),
	)
	return {
		serviceCount: new Set(Arr.map(rows, (row) => row.serviceName)).size,
		ownServiceCount: new Set(Arr.map(ownRows, (row) => row.serviceName)).size,
		slowest:
			slowest === null
				? null
				: { serviceName: slowest.serviceName, p95LatencyMs: slowest.p95LatencyMs },
		mostErrors:
			failing === null ? null : { serviceName: failing.serviceName, errorRate: failing.errorRate },
	}
}

/** The org's last 24 hours of services, as findings. */
export const readLiveFindings = (timeZone: string) =>
	currentWindow({ preset: "24h", snap: false, timeZone }).pipe(
		Effect.flatMap((window) => getServiceOverview({ data: window })),
		Effect.map((response) =>
			findingsOf(
				Arr.map(response.data, (row) => ({
					serviceName: String(row.serviceName),
					p95LatencyMs: row.p95LatencyMs,
					errorRate: row.errorRate,
				})),
			),
		),
	)
