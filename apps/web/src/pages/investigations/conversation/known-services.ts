import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { Number as Num, Clock, Effect, Array as Arr } from "effect"
import { loadServicesFacets } from "../../../queries/overview"

/**
 * The org's service names from the snapped 24 h services facets probe the overview also runs
 * (shared, so one request). A failure leaves table cells as plain text.
 */
export const loadKnownServices = (orgId: string) =>
	Effect.gen(function* () {
		const end = yield* Clock.currentTimeMillis
		const range = snapRangeForCache({
			startTime: formatWarehouseDateTime(
				Num.subtract(end, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
			),
			endTime: formatWarehouseDateTime(end),
		})
		const response = yield* loadServicesFacets(orgId, range)
		return Arr.filter(
			Arr.map(response.data.services, (service) => service.name),
			(name) => name !== "",
		)
	}).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
