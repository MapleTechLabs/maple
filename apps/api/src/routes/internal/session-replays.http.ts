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
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(value), (value) => Option.getOrUndefined(parseUtc(value))),
	)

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
								...Option.match(Option.fromUndefinedOr(payload.serviceName), {
									onNone: () => undefined,
									onSome: (serviceName) => ({ serviceName }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.browser), {
									onNone: () => undefined,
									onSome: (browser) => ({ browser }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.country), {
									onNone: () => undefined,
									onSome: (country) => ({ country }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.deviceType), {
									onNone: () => undefined,
									onSome: (deviceType) => ({ deviceType }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.userId), {
									onNone: () => undefined,
									onSome: (userId) => ({ userId }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.userSearch), {
									onNone: () => undefined,
									onSome: (userSearch) => ({ userSearch }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.groupName), {
									onNone: () => undefined,
									onSome: (groupName) => ({ groupName }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.groupId), {
									onNone: () => undefined,
									onSome: (groupId) => ({ groupId }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.visitorId), {
									onNone: () => undefined,
									onSome: (visitorId) => ({ visitorId }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.hasErrors), {
									onNone: () => undefined,
									onSome: (hasErrors) => ({ hasErrors }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.search), {
									onNone: () => undefined,
									onSome: (search) => ({ search }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.pagePath), {
									onNone: () => undefined,
									onSome: (pagePath) => ({ pagePath }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.tags), {
									onNone: () => undefined,
									onSome: (tags) => ({ tags }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.durationMinMs), {
									onNone: () => undefined,
									onSome: (durationMinMs) => ({ durationMinMs }),
								}),
								...Option.match(Option.fromUndefinedOr(payload.durationMaxMs), {
									onNone: () => undefined,
									onSome: (durationMaxMs) => ({ durationMaxMs }),
								}),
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
							...Option.match(Option.fromUndefinedOr(startTime), {
								onNone: () => undefined,
								onSome: (startTime) => ({ startTime }),
							}),
							...Option.match(Option.fromUndefinedOr(endTime), {
								onNone: () => undefined,
								onSome: (endTime) => ({ endTime }),
							}),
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
