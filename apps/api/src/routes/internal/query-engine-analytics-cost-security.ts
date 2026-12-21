import { securityTenant } from "./security-tenant"
import {
	CostBreakdownResponse,
	CostSourcesResponse,
	CostTimeseriesResponse,
	CostTotalsResponse,
	CurrentTenant,
	ProductEventNamesResponse,
	ProductEventTraceSamplesResponse,
	ProductEventsForTraceResponse,
	ProductEventsFunnelBreakdownResponse,
	ProductEventsFunnelLeaversResponse,
	ProductEventsFunnelResponse,
	ProductEventsFunnelTimingResponse,
	ProductEventsPathsResponse,
	SearchConsoleLandingPagesResponse,
	SearchConsoleOverviewResponse,
	SearchConsoleTimeseriesResponse,
	SearchConsoleTopPagesResponse,
	SearchConsoleTopQueriesResponse,
	SecurityExposureResponse,
	SecurityRuntimesResponse,
	WebAnalyticsAiCrawlersResponse,
	WebAnalyticsAiReferralsResponse,
	WebAnalyticsBreakdownsResponse,
	WebAnalyticsEventsResponse,
	WebAnalyticsLiveResponse,
	WebAnalyticsPagesResponse,
	WebAnalyticsPageviewsResponse,
	WebAnalyticsSummaryResponse,
	WebAnalyticsTimeseriesResponse,
	type CostBreakdownRequest,
	type CostTimeseriesRequest,
	type CostTotalsRequest,
	type SecurityExposureRequest,
	type SecurityRuntimesRequest,
	type WebAnalyticsAiCrawlersRequest,
	type WebAnalyticsBreakdownsRequest,
	type WebAnalyticsLiveRequest,
	type WebAnalyticsSummaryRequest,
} from "@maple/domain/http"
import { SESSION_LIVE_WINDOW_SECONDS } from "@maple/domain/query-engine"
import { isAiContentFormat } from "@maple/domain/ai-traffic"
import { type Context, DateTime, Effect, Order, Array as Arr } from "effect"
import { isMissingProductEvents } from "@maple/backend-core/warehouse/missing-table"
import { validateFunnelDefinition, validatePathsDefinition } from "@maple/backend-core/queries/query-helpers"
import { Queries } from "@maple/backend-core/queries/registry"
import { productEventsFunnelOpts, productEventsPathsOpts } from "@maple/query-engine/registry"
import { makeRollupFallback } from "@maple/backend-core/queries/dashboard-reads"
import type { makeQueryRunners, QueryRunnerDeps } from "@maple/backend-core/queries/query-runner"
import type { makeSearchConsoleReads } from "@maple/backend-integrations/google-search-console/search-console-reads"
import type { CostReads } from "@maple/backend-cost/cost-reads"
import type { RuntimeAdvisoryCatalog } from "@maple/backend-security/security/RuntimeAdvisoryCatalog"
import type { RuntimeReleaseCatalog } from "@maple/backend-security/security/RuntimeReleaseCatalog"
import { advisoryTargetOf } from "@maple/domain/runtime-advisories"
import { attackStagesOf } from "@maple/domain/security-telemetry"
import { type RuntimeProduct, runtimeProductOf } from "@maple/domain/runtime-posture"
import { makeServeRows, serveData } from "./serve-rows"

const withProductEventsFallback = makeRollupFallback(
	isMissingProductEvents,
	"product_events is absent on this cluster; reading raw session_events. Apply ClickHouse schema to restore the fast path.",
)

export const makeAnalyticsCostSecurityHandlers = ({
	warehouse,
	runQuery,
	runQueryFirst,
	searchConsole,
	cost,
	runtimeReleases,
	runtimeAdvisories,
}: {
	readonly warehouse: QueryRunnerDeps["warehouse"]
	readonly runQuery: ReturnType<typeof makeQueryRunners>["runQuery"]
	readonly runQueryFirst: ReturnType<typeof makeQueryRunners>["runQueryFirst"]
	readonly searchConsole: ReturnType<typeof makeSearchConsoleReads>
	readonly cost: Context.Service.Shape<typeof CostReads>
	readonly runtimeReleases: Context.Service.Shape<typeof RuntimeReleaseCatalog>
	readonly runtimeAdvisories: Context.Service.Shape<typeof RuntimeAdvisoryCatalog>
}) => {
	const serve = makeServeRows(runQuery, runQueryFirst)

	return {
		webAnalyticsSummary: ({ payload }: { readonly payload: WebAnalyticsSummaryRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const row = yield* withProductEventsFallback(
					(t, pl) => runQueryFirst(Queries.webAnalyticsSummary, t, pl),
					(t, pl) => runQueryFirst(Queries.webAnalyticsSummaryRaw, t, pl),
					tenant,
					payload,
				)
				// A window with no sessions returns no rows at all, not a row of
				// zeroes — the page needs the zeroes to render its empty state.
				return new WebAnalyticsSummaryResponse({
					data: {
						visitors: row?.visitors ?? 0,
						sessions: row?.sessions ?? 0,
						newSessions: row?.newSessions ?? 0,
						bouncedSessions: row?.bouncedSessions ?? 0,
						identifiedSessions: row?.identifiedSessions ?? 0,
						unknownHistorySessions: row?.unknownHistorySessions ?? 0,
						avgDurationMs: row?.avgDurationMs ?? 0,
						botSessions: row?.botSessions ?? 0,
					},
				})
			}),
		webAnalyticsLive: ({ payload }: { readonly payload: WebAnalyticsLiveRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const row = yield* withProductEventsFallback(
					(t, pl) => runQueryFirst(Queries.webAnalyticsLive, t, pl),
					(t, pl) => runQueryFirst(Queries.webAnalyticsLiveRaw, t, pl),
					tenant,
					payload,
				)
				// Nobody on the site returns no rows, not a row of zeroes — and
				// "0 online" is the whole point of the badge, so fill them in.
				return new WebAnalyticsLiveResponse({
					data: {
						visitors: row?.visitors ?? 0,
						sessions: row?.sessions ?? 0,
						windowSeconds: SESSION_LIVE_WINDOW_SECONDS,
					},
				})
			}),
		webAnalyticsTimeseries: serve.fallbackRows(
			withProductEventsFallback,
			Queries.webAnalyticsTimeseries,
			Queries.webAnalyticsTimeseriesRaw,
			WebAnalyticsTimeseriesResponse,
		),
		webAnalyticsPageviews: serve.fallbackRows(
			withProductEventsFallback,
			Queries.webAnalyticsPageviews,
			Queries.webAnalyticsPageviewsRaw,
			WebAnalyticsPageviewsResponse,
		),
		webAnalyticsPages: serve.fallbackRows(
			withProductEventsFallback,
			Queries.webAnalyticsPages,
			Queries.webAnalyticsPagesRaw,
			WebAnalyticsPagesResponse,
		),
		webAnalyticsEvents: serve.fallbackRows(
			withProductEventsFallback,
			Queries.webAnalyticsEvents,
			Queries.webAnalyticsEventsRaw,
			WebAnalyticsEventsResponse,
		),
		webAnalyticsBreakdowns: ({ payload }: { readonly payload: WebAnalyticsBreakdownsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const rows = yield* withProductEventsFallback(
					(t, pl) => runQuery(Queries.webAnalyticsBreakdowns, t, pl),
					(t, pl) => runQuery(Queries.webAnalyticsBreakdownsRaw, t, pl),
					tenant,
					payload,
				)
				const buckets = {
					referrerHosts: [] as Array<{ name: string; count: number }>,
					countries: [] as Array<{ name: string; count: number }>,
					deviceTypes: [] as Array<{ name: string; count: number }>,
					browsers: [] as Array<{ name: string; count: number }>,
					operatingSystems: [] as Array<{ name: string; count: number }>,
					languages: [] as Array<{ name: string; count: number }>,
					utmSources: [] as Array<{ name: string; count: number }>,
					utmMediums: [] as Array<{ name: string; count: number }>,
					utmCampaigns: [] as Array<{ name: string; count: number }>,
					entryPaths: [] as Array<{ name: string; count: number }>,
					exitPaths: [] as Array<{ name: string; count: number }>,
					hosts: [] as Array<{ name: string; count: number }>,
				}
				// facetType → response key. A table rather than a twelve-arm switch:
				// the mapping is the whole content of this step, and the keys have to
				// stay in step with WebAnalyticsFacetKey in the query builder.
				const bucketOf: Record<string, keyof typeof buckets> = {
					referrerHost: "referrerHosts",
					country: "countries",
					deviceType: "deviceTypes",
					browserName: "browsers",
					osName: "operatingSystems",
					language: "languages",
					utmSource: "utmSources",
					utmMedium: "utmMediums",
					utmCampaign: "utmCampaigns",
					entryPath: "entryPaths",
					exitPath: "exitPaths",
					host: "hosts",
				} satisfies Record<string, keyof typeof buckets>
				for (const row of rows) {
					const key = bucketOf[row.facetType]
					if (key) buckets[key].push({ name: row.name, count: row.count })
				}
				return new WebAnalyticsBreakdownsResponse({ data: buckets })
			}),
		webAnalyticsAiReferrals: serve.fallbackRows(
			withProductEventsFallback,
			Queries.webAnalyticsAiReferrals,
			Queries.webAnalyticsAiReferralsRaw,
			WebAnalyticsAiReferralsResponse,
		),
		// No raw fallback: `ai_crawler_requests` is the only source, and a cluster
		// without migration 0033 answers 502 while the referral half still renders.
		webAnalyticsAiCrawlers: ({ payload }: { readonly payload: WebAnalyticsAiCrawlersRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* warehouse.warmRoute(tenant)
				const [crawlers, formats, pages] = yield* Effect.all(
					[
						runQuery(Queries.webAnalyticsAiCrawlers, tenant, payload),
						runQuery(Queries.webAnalyticsAiCrawlerFormats, tenant, payload),
						runQuery(Queries.webAnalyticsAiCrawledPages, tenant, payload),
					],
					{ concurrency: 3 },
				)
				return new WebAnalyticsAiCrawlersResponse({
					data: {
						crawlers: Arr.map(crawlers, (row) => ({
							crawler: row.crawler,
							requests: row.requests,
							failedRequests: row.failedRequests,
							pages: row.pages,
							lastSeen: DateTime.formatIso(row.lastSeen),
						})),
						formats: Arr.flatMap(formats, (row) =>
							isAiContentFormat(row.format)
								? [
										{
											format: row.format,
											requests: row.requests,
											failedRequests: row.failedRequests,
											pages: row.pages,
											crawlers: row.crawlers,
										},
									]
								: [],
						),
						pages: Arr.map(pages, (row) => ({
							host: row.host,
							path: row.path,
							requests: row.requests,
							crawlers: row.crawlers,
							lastSeen: DateTime.formatIso(row.lastSeen),
						})),
					},
				})
			}),
		// Search Console reads the ingest-pinned table; landing pages also join web analytics.
		searchConsoleOverview: serveData(searchConsole.overview, SearchConsoleOverviewResponse),
		searchConsoleTimeseries: serveData(searchConsole.timeseries, SearchConsoleTimeseriesResponse),
		searchConsoleTopQueries: serveData(searchConsole.topQueries, SearchConsoleTopQueriesResponse),
		searchConsoleTopPages: serveData(searchConsole.topPages, SearchConsoleTopPagesResponse),
		searchConsoleLandingPages: serveData(searchConsole.landingPages, SearchConsoleLandingPagesResponse),
		costTotals: ({ payload }: { readonly payload: CostTotalsRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const data = yield* cost.totals(tenant, payload)
				return new CostTotalsResponse(data)
			}),
		costTimeseries: ({ payload }: { readonly payload: CostTimeseriesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const data = yield* cost.timeseries(tenant, payload)
				return new CostTimeseriesResponse(data)
			}),
		costBreakdown: ({ payload }: { readonly payload: CostBreakdownRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const data = yield* cost.breakdown(tenant, payload)
				return new CostBreakdownResponse(data)
			}),
		costSources: () =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const data = yield* cost.sources(tenant)
				return new CostSourcesResponse(data)
			}),
		// No raw fallback, like the crawler tab: a cluster without migration 0050 answers 502.
		securityExposure: ({ payload }: { readonly payload: SecurityExposureRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* securityTenant
				yield* warehouse.warmRoute(tenant)
				const [signatures, exposed, sources, timeline] = yield* Effect.all(
					[
						runQuery(Queries.scannerSignatures, tenant, payload),
						runQuery(Queries.scannerExposed, tenant, payload),
						runQuery(Queries.scannerSources, tenant, payload),
						runQuery(Queries.scannerTimeline, tenant, payload),
					],
					{ concurrency: 4 },
				)
				return new SecurityExposureResponse({
					data: {
						signatures: Arr.map(signatures, (row) => ({
							signature: row.signature,
							service: row.service,
							requests: row.requests,
							inPath: row.inPath,
							answered: row.answered,
							sources: row.sources,
							lastSeen: DateTime.formatIso(row.lastSeen),
						})),
						exposed: Arr.map(exposed, (row) => ({
							service: row.service,
							host: row.host,
							path: row.path,
							signature: row.signature,
							httpStatus: row.httpStatus,
							requests: row.requests,
							lastSeen: DateTime.formatIso(row.lastSeen),
							sampleTraceId: row.sampleTraceId,
						})),
						sources: Arr.map(sources, (row) => ({
							clientAddress: row.clientAddress,
							requests: row.requests,
							signatures: row.signatures,
							scanner: row.scanner,
							userAgent: row.userAgent,
							lastSeen: DateTime.formatIso(row.lastSeen),
							stages: attackStagesOf(row),
							agent: row.agent,
						})),
						timeline: Arr.map(timeline, (row) => ({
							bucket: DateTime.formatIso(row.bucket),
							requests: row.requests,
							answered: row.answered,
						})),
					},
				})
			}),
		securityRuntimes: ({ payload }: { readonly payload: SecurityRuntimesRequest }) =>
			Effect.gen(function* () {
				const tenant = yield* securityTenant
				yield* warehouse.warmRoute(tenant)
				const rows = yield* runQuery(Queries.runtimeVersions, tenant, payload)
				const products = Arr.flatMap(rows, (row): ReadonlyArray<RuntimeProduct> => {
					const product = runtimeProductOf(row.runtimeName, row.sdkLanguage)
					return product === undefined || row.runtimeVersion === "" ? [] : [product]
				})
				// Busiest services first, so the read cap drops the quietest versions.
				const busiestFirst = Arr.sort(
					rows,
					Order.flip(Order.mapInput(Order.Number, (row: (typeof rows)[number]) => row.spans)),
				)
				const targets = Arr.flatMap(busiestFirst, (row) => {
					const target = advisoryTargetOf(row)
					return target === undefined ? [] : [target]
				})
				const [releases, advisories] = yield* Effect.all(
					[runtimeReleases.releases(products), runtimeAdvisories.advisories(targets)],
					{ concurrency: 2 },
				)
				return new SecurityRuntimesResponse({
					data: {
						runtimes: Arr.map(rows, (row) => ({
							service: row.service,
							environment: row.environment,
							runtimeName: row.runtimeName,
							runtimeVersion: row.runtimeVersion,
							executableName: row.executableName,
							sdkLanguage: row.sdkLanguage,
							sdkName: row.sdkName,
							sdkVersion: row.sdkVersion,
							spans: row.spans,
							lastSeen: DateTime.formatIso(row.lastSeen),
						})),
						releases,
						advisories: advisories.advisories,
						advisoriesSkipped: advisories.skipped,
					},
				})
			}),
		// Funnels have no raw-`session_events` fallback: server and mobile
		// events exist only in `product_events`, so a cluster without the table
		// surfaces the missing-table error instead of a silently smaller funnel.
		productEventsFunnel: serve.checkedRows(
			(payload) => validateFunnelDefinition(productEventsFunnelOpts(payload)),
			Queries.productEventsFunnel,
			ProductEventsFunnelResponse,
		),
		productEventsFunnelBreakdown: serve.checkedRows(
			// The breakdown builder, not the plain one: `limit` is validated
			// only there, and an unvalidated one throws inside `compile`.
			(payload) =>
				validateFunnelDefinition({
					...productEventsFunnelOpts(payload),
					breakdownBy: payload.breakdownBy,
					limit: payload.limit,
				}),
			Queries.productEventsFunnelBreakdown,
			ProductEventsFunnelBreakdownResponse,
		),
		productEventsFunnelTiming: serve.checkedRows(
			(payload) => validateFunnelDefinition(productEventsFunnelOpts(payload), "details"),
			Queries.productEventsFunnelTiming,
			ProductEventsFunnelTimingResponse,
		),
		productEventsFunnelLeavers: serve.checkedRows(
			(payload) => validateFunnelDefinition(productEventsFunnelOpts(payload), "details"),
			Queries.productEventsFunnelLeavers,
			ProductEventsFunnelLeaversResponse,
		),
		productEventsPaths: serve.checkedRows(
			(payload) => validatePathsDefinition(productEventsPathsOpts(payload)),
			Queries.productEventsPaths,
			ProductEventsPathsResponse,
		),
		productEventNames: serve.rows(Queries.productEventNames, ProductEventNamesResponse),
		// Both directions of the trace ↔ product-event link.
		productEventsForTrace: serve.rows(Queries.productEventsForTrace, ProductEventsForTraceResponse),
		productEventTraceSamples: serve.rows(
			Queries.productEventTraceSamples,
			ProductEventTraceSamplesResponse,
		),
	}
}
