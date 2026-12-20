import { HttpApiBuilder } from "effect/http-api"
import {
	CurrentTenant,
	MapleInternalApi,
	ReplaysFacetsResponse,
	SessionTraceSummariesResponse,
} from "@maple/domain/http"
import { DateTime, Effect, Option, Array as Arr } from "effect"
import { parseUtc } from "@maple/query-engine"
import { SessionReplayReadService } from "@maple/backend-observability/session-replays/SessionReplayReadService"
import { decodeTraceId } from "../warehouse-ids"

/** An optional, already validated window bound as a `DateTime.Utc`. */
const optionalUtc = (value: string | undefined) =>
	value === undefined ? undefined : Option.getOrUndefined(parseUtc(value))

/**
 * Dashboard-only session-replay helpers.
 *
 * Facet counts feed the replays filter sidebar and trace summaries feed a
 * session's timeline — both are shaped by what those views render, so they stay
 * off the public API.
 */
export const HttpSessionReplaysInternalLive = HttpApiBuilder.group(
	MapleInternalApi,
	"sessionReplaysInternal",
	(handlers) =>
		Effect.gen(function* () {
			const replays = yield* SessionReplayReadService

			return handlers
				.handle("facets", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
						const rows = yield* replays.facets(
							tenant,
							{
								...(payload.serviceName === undefined
									? undefined
									: { serviceName: payload.serviceName }),
								...(payload.browser === undefined ? undefined : { browser: payload.browser }),
								...(payload.country === undefined ? undefined : { country: payload.country }),
								...(payload.deviceType === undefined
									? undefined
									: { deviceType: payload.deviceType }),
								...(payload.userId === undefined ? undefined : { userId: payload.userId }),
								...(payload.userSearch === undefined
									? undefined
									: { userSearch: payload.userSearch }),
								...(payload.groupName === undefined
									? undefined
									: { groupName: payload.groupName }),
								...(payload.groupId === undefined ? undefined : { groupId: payload.groupId }),
								...(payload.visitorId === undefined
									? undefined
									: { visitorId: payload.visitorId }),
								...(payload.hasErrors === undefined
									? undefined
									: { hasErrors: payload.hasErrors }),
								...(payload.search === undefined ? undefined : { search: payload.search }),
								...(payload.pagePath === undefined
									? undefined
									: { pagePath: payload.pagePath }),
								...(payload.tags === undefined ? undefined : { tags: payload.tags }),
							},
							{ startTime: payload.startTime, endTime: payload.endTime },
						)
						// The union derives its row schema from the first branch, so `count` is
						// already a number here even where ClickHouse quotes a UInt64.
						const pick = (facetType: string) =>
							Arr.map(
								Arr.filter(rows, (row) => row.facetType === facetType),
								(row) => ({ name: row.name, count: row.count }),
							)
						// The percentile branches ride the same {name, count} shape as the
						// facets, with the quantile in `count` — read them back by label.
						const countOf = (predicate: (row: (typeof rows)[number]) => boolean) =>
							Option.match(Arr.findFirst(rows, predicate), {
								onNone: () => 0,
								onSome: (row) => row.count,
							})
						const stat = (name: string) =>
							countOf((row) => row.facetType === "durationStat" && row.name === name)
						return new ReplaysFacetsResponse({
							services: pick("service"),
							browsers: pick("browser"),
							countries: pick("country"),
							devices: pick("device"),
							groups: pick("group"),
							pages: pick("page"),
							tags: pick("tag"),
							errorCount: countOf((row) => row.facetType === "error"),
							totalSessions: countOf((row) => row.facetType === "total"),
							liveSessions: countOf((row) => row.facetType === "live"),
							durationBuckets: pick("durationBucket"),
							durationP50: stat("p50"),
							durationP95: stat("p95"),
						})
					}),
				)
				.handle("traceSummaries", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* Effect.annotateCurrentSpan({
							orgId: tenant.orgId,
							"maple.trace.count": payload.traceIds.length,
						})
						const startTime = optionalUtc(payload.windowStart)
						const endTime = optionalUtc(payload.windowEnd)
						const rows = yield* replays.traceSummaries(tenant, {
							traceIds: payload.traceIds,
							...(startTime === undefined ? undefined : { startTime }),
							...(endTime === undefined ? undefined : { endTime }),
						})
						return new SessionTraceSummariesResponse({
							data: Arr.map(rows, (row) => ({
								...row,
								startTime: DateTime.formatIso(row.startTime),
								traceId: decodeTraceId(row.traceId),
							})),
						})
					}),
				)
		}),
)
