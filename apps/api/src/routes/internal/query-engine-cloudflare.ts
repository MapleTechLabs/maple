import {
	CurrentTenant,
	type CloudflareInfraZonesRequest,
	type CloudflareInfraZoneTimeseriesRequest,
	type CloudflareInfraZoneDetailRequest,
	type CloudflareInfraWorkerDetailRequest,
	type CloudflareInfraZoneSecurityRequest,
	type CloudflareInfraZoneDnsRequest,
	type CloudflareInfraZoneBreakdownRequest,
	type CloudflareInfraZoneFacetsRequest,
	type CloudflareInfraPlatformResourcesRequest,
	type CloudflareInfraWorkersRequest,
	CloudflareInfraZonesResponse,
	CloudflareInfraZoneTimeseriesResponse,
	CloudflareInfraZoneDetailResponse,
	CloudflareInfraWorkerDetailResponse,
	CloudflareInfraZoneSecurityResponse,
	CloudflareInfraZoneBreakdownResponse,
	CloudflareInfraZoneDnsResponse,
	CloudflareInfraZoneFacetsResponse,
	CloudflareInfraPlatformResourcesResponse,
	CloudflareInfraWorkersResponse,
} from "@maple/domain/http"
import { Number as Num, Effect, Option, Array as Arr } from "effect"
import { toCloudflareFilters } from "@maple/backend-core/queries/query-helpers"
import { Queries } from "@maple/backend-core/queries/registry"
import * as Integrations from "@maple/query-engine-integrations"
import { CLOUDFLARE_BREAKDOWN_OTHER_KEY } from "@maple/domain/cloud-platform"
import type { makeQueryRunners, QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"

/**
 * Payload → query-engine filter opts. Every Cloudflare zone endpoint carries the same optional
 * filter bag, and which of them a given panel can honor depends on the metric families it reads —
 * `Integrations.cloudflareIgnoredFiltersFor` answers that, and the answer ships in the response so the UI can
 * mark a panel zone-wide instead of pretending the filter applied.
 */

export const makeCloudflareHandlers = (
	warehouse: QueryRunnerDeps["warehouse"],
	runQuery: ReturnType<typeof makeQueryRunners>["runQuery"],
) => ({
	cloudflareInfraZones: ({ payload }: { readonly payload: CloudflareInfraZonesRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			// Counters (metrics_sum) + percentiles (metrics_gauge) run
			// concurrently, then merge by ServiceName — same shape as
			// serviceCloudflareStats.
			const filters = toCloudflareFilters(payload)
			yield* warehouse.warmRoute(tenant)
			const [counterRows, latencyRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraZoneCounters, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneLatency, tenant, payload),
				],
				{ concurrency: 2 },
			)
			const latencyByService = new Map(Arr.map(latencyRows, (row) => [row.serviceName, row]))
			const data = Arr.map(counterRows, (row) => {
				const latency = latencyByService.get(row.serviceName)
				return {
					serviceName: row.serviceName,
					requests: row.requests,
					errors5xx: row.errors5xx,
					errors4xx: row.errors4xx,
					requests2xx: row.requests2xx,
					requests3xx: row.requests3xx,
					cacheHits: row.cacheHits,
					cacheableRequests: row.cacheableRequests,
					bytes: row.bytes,
					visits: row.visits,
					ttfbP50Ms: latency?.ttfbP50Ms ?? 0,
					ttfbP95Ms: latency?.ttfbP95Ms ?? 0,
					ttfbP99Ms: latency?.ttfbP99Ms ?? 0,
					originP50Ms: latency?.originP50Ms ?? 0,
					originP95Ms: latency?.originP95Ms ?? 0,
					originP99Ms: latency?.originP99Ms ?? 0,
				}
			})
			return new CloudflareInfraZonesResponse({
				data,
				// The latency columns are zone-wide by construction, so a dimension filter
				// narrows the counters but never the percentiles beside them.
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.requests,
					Integrations.CF_METRIC.bytes,
					Integrations.CF_METRIC.visits,
				]),
			})
		}),
	cloudflareInfraZoneTimeseries: ({
		payload,
	}: {
		readonly payload: CloudflareInfraZoneTimeseriesRequest
	}) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const filters = toCloudflareFilters(payload)
			const rows = yield* runQuery(Queries.cloudflareInfraZoneTimeseries, tenant, payload)
			return new CloudflareInfraZoneTimeseriesResponse({
				data: Arr.map(rows, (row) => ({ ...row })),
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.requests,
				]),
			})
		}),
	cloudflareInfraZoneDetail: ({ payload }: { readonly payload: CloudflareInfraZoneDetailRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const filters = toCloudflareFilters(payload)
			yield* warehouse.warmRoute(tenant)
			const [statusRows, cacheRows, latencyRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraZoneDetailStatus, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneDetailCache, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneDetailLatency, tenant, payload),
				],
				{ concurrency: 3 },
			)
			return new CloudflareInfraZoneDetailResponse({
				statusBuckets: Arr.map(statusRows, (row) => ({ ...row })),
				cacheBuckets: Arr.map(cacheRows, (row) => ({ ...row })),
				latencyBuckets: Arr.map(latencyRows, (row) => ({ ...row })),
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.requests,
				]),
				latencyIgnoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.edgeTtfb,
					Integrations.CF_METRIC.originDuration,
				]),
			})
		}),
	cloudflareInfraWorkerDetail: ({ payload }: { readonly payload: CloudflareInfraWorkerDetailRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			yield* warehouse.warmRoute(tenant)
			const [outcomeRows, latencyRows, durableObjectRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraWorkerDetailOutcomes, tenant, payload),
					runQuery(Queries.cloudflareInfraWorkerDetailLatency, tenant, payload),
					runQuery(Queries.cloudflareInfraWorkerDetailDurableObjects, tenant, payload),
				],
				{ concurrency: 3 },
			)
			return new CloudflareInfraWorkerDetailResponse({
				outcomeBuckets: Arr.map(outcomeRows, (row) => ({ ...row })),
				latencyBuckets: Arr.map(latencyRows, (row) => ({ ...row })),
				durableObjectBuckets: Arr.map(durableObjectRows, (row) => ({ ...row })),
			})
		}),
	cloudflareInfraZoneSecurity: ({ payload }: { readonly payload: CloudflareInfraZoneSecurityRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const filters = toCloudflareFilters(payload)
			yield* warehouse.warmRoute(tenant)
			const [bucketRows, topRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraZoneFirewallTimeseries, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneFirewallTop, tenant, payload),
				],
				{ concurrency: 2 },
			)
			return new CloudflareInfraZoneSecurityResponse({
				buckets: Arr.map(bucketRows, (row) => ({ ...row })),
				top: Arr.map(topRows, (row) => ({ ...row })),
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.firewallEvents,
				]),
			})
		}),
	cloudflareInfraZoneDns: ({ payload }: { readonly payload: CloudflareInfraZoneDnsRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const filters = toCloudflareFilters(payload)
			yield* warehouse.warmRoute(tenant)
			const [bucketRows, nameRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraZoneDnsTimeseries, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneDnsBreakdown, tenant, payload),
				],
				{ concurrency: 2 },
			)
			return new CloudflareInfraZoneDnsResponse({
				buckets: Arr.map(bucketRows, (row) => ({ ...row })),
				names: Arr.map(nameRows, (row) => ({ ...row })),
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(filters, [
					Integrations.CF_METRIC.dnsQueries,
				]),
			})
		}),
	cloudflareInfraZoneBreakdown: ({ payload }: { readonly payload: CloudflareInfraZoneBreakdownRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const filters = toCloudflareFilters(payload)
			yield* warehouse.warmRoute(tenant)
			const [totalRows, coverageRows, zoneRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraZoneBreakdownTotals, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneBreakdownCoverage, tenant, payload),
					runQuery(Queries.cloudflareInfraZoneBreakdownZoneTotal, tenant, payload),
				],
				{ concurrency: 3 },
			)
			const topKeys = Arr.map(
				Arr.filter(totalRows, (row) => row.key !== CLOUDFLARE_BREAKDOWN_OTHER_KEY).slice(
					0,
					Integrations.CLOUDFLARE_BREAKDOWN_SERIES_LIMIT,
				),
				(row) => row.key,
			)
			const bucketRows: ReadonlyArray<Integrations.CloudflareZoneBreakdownTimeseriesOutput> =
				topKeys.length === 0
					? []
					: yield* runQuery(Queries.cloudflareInfraZoneBreakdownTimeseries, tenant, {
							...payload,
							topKeys,
						})
			const coverage = coverageRows[0]
			const zoneRequests = Option.match(
				Arr.findFirst(zoneRows, (row) => row.serviceName === payload.serviceName),
				{ onNone: () => 0, onSome: (row) => row.requests ?? 0 },
			)
			// Breakdown metrics are a per-window top-N fold of what Cloudflare returned, so
			// they can only ever undercount the zone. Clamp rather than surface a negative.
			const unattributed = Num.ReducerMax.combine(
				0,
				Num.subtract(zoneRequests, coverage?.attributedRequests ?? 0),
			)
			return new CloudflareInfraZoneBreakdownResponse({
				totals: Arr.map(totalRows, (row) => ({ ...row })),
				buckets: Arr.map(bucketRows, (row) => ({ ...row })),
				unattributed,
				coverageStart:
					coverage?.coverageStart != null && coverage.coverageStart !== ""
						? coverage.coverageStart
						: null,
				ignoredFilters: Integrations.cloudflareIgnoredFiltersFor(
					filters,
					Integrations.cloudflareBreakdownMetrics(payload.dimension),
				),
			})
		}),
	cloudflareInfraZoneFacets: ({ payload }: { readonly payload: CloudflareInfraZoneFacetsRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const rows = yield* runQuery(Queries.cloudflareInfraZoneFacets, tenant, payload)
			const buckets = {
				hosts: [] as Array<{ name: string; count: number }>,
				cacheStatuses: [] as Array<{ name: string; count: number }>,
				statusClasses: [] as Array<{ name: string; count: number }>,
				paths: [] as Array<{ name: string; count: number }>,
				countries: [] as Array<{ name: string; count: number }>,
				methods: [] as Array<{ name: string; count: number }>,
				protocols: [] as Array<{ name: string; count: number }>,
				deviceTypes: [] as Array<{ name: string; count: number }>,
			}
			for (const row of rows) {
				// `count` is decoded by the union's derived row schema; `|| 0` only
				// covers a NaN sum.
				const entry = { name: row.name, count: row.count }
				switch (row.facetType) {
					case "host":
						buckets.hosts.push(entry)
						break
					case "cacheStatus":
						buckets.cacheStatuses.push(entry)
						break
					case "statusClass":
						buckets.statusClasses.push(entry)
						break
					case "path":
						buckets.paths.push(entry)
						break
					case "country":
						buckets.countries.push(entry)
						break
					case "method":
						buckets.methods.push(entry)
						break
					case "protocol":
						buckets.protocols.push(entry)
						break
					case "deviceType":
						buckets.deviceTypes.push(entry)
						break
				}
			}
			return new CloudflareInfraZoneFacetsResponse({ data: buckets })
		}),
	cloudflareInfraPlatformResources: ({
		payload,
	}: {
		readonly payload: CloudflareInfraPlatformResourcesRequest
	}) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			yield* warehouse.warmRoute(tenant)
			const [queueRows, doRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraQueueGauges, tenant, payload),
					runQuery(Queries.cloudflareInfraDurableObjects, tenant, payload),
				],
				{ concurrency: 2 },
			)
			return new CloudflareInfraPlatformResourcesResponse({
				queues: Arr.map(queueRows, (row) => ({ ...row })),
				durableObjects: Arr.map(doRows, (row) => ({ ...row })),
			})
		}),
	cloudflareInfraWorkers: ({ payload }: { readonly payload: CloudflareInfraWorkersRequest }) =>
		Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			yield* warehouse.warmRoute(tenant)
			const [counterRows, latencyRows] = yield* Effect.all(
				[
					runQuery(Queries.cloudflareInfraWorkerCounters, tenant, payload),
					runQuery(Queries.cloudflareInfraWorkerLatency, tenant, payload),
				],
				{ concurrency: 2 },
			)
			// Keyed by account too: same-named scripts in two accounts are different Workers.
			const workerKey = (row: { serviceName: string; accountId: string }) =>
				`${row.accountId}|${row.serviceName}`
			const latencyByWorker = new Map(Arr.map(latencyRows, (row) => [workerKey(row), row]))
			const data = Arr.map(counterRows, (row) => {
				const latency = latencyByWorker.get(workerKey(row))
				return {
					serviceName: row.serviceName,
					accountId: row.accountId,
					requests: row.requests,
					errors: row.errors,
					subrequests: row.subrequests,
					cpuP50Ms: latency?.cpuP50Ms ?? 0,
					cpuP99Ms: latency?.cpuP99Ms ?? 0,
					durationP50Ms: latency?.durationP50Ms ?? 0,
					durationP99Ms: latency?.durationP99Ms ?? 0,
				}
			})
			return new CloudflareInfraWorkersResponse({ data })
		}),
})
