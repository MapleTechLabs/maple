import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import type { V2WidgetSummaryService } from "@maple/domain/http/v2"
import {
	MapleApiV2,
	timestamp,
	WIDGET_SUMMARY_ISSUE_LIMIT,
	WIDGET_SUMMARY_ISSUES_WINDOW_SECONDS,
	WIDGET_SUMMARY_SCHEMA_VERSION,
	WIDGET_SUMMARY_SERIES_LIMIT,
	WIDGET_SUMMARY_SERVICE_LIMIT,
	WIDGET_SUMMARY_THROUGHPUT_WINDOW_SECONDS,
} from "@maple/domain/http/v2"
import { computeBucketSeconds, formatWarehouseDateTime } from "@maple/query-engine"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { Number as Num, Clock, DateTime, Effect, Schema, Array as Arr, Record as Rec, Option } from "effect"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import {
	TelemetryReadService,
	type ServiceBaselines,
} from "@maple/backend-core/warehouse/TelemetryReadService"
import { toService } from "./telemetry.http"

/**
 * The one read behind the iOS Home Screen widgets.
 *
 * Composed here rather than by the client, because the client is a WidgetKit
 * timeline provider with seconds of wall clock: what used to be four requests
 * (`/v2/error_issues`, `/v2/services`, and two `/v2/traces/timeseries`) is one.
 * See the contract in `packages/domain/src/http/v2/widget-summary.ts` for why
 * this is its own resource family and not a shaped view over those.
 *
 * The windows are built here from constants, never from the caller — which is
 * also why this route validates none of them. `parseWindow` and
 * `validateTimeseriesBucket` exist to turn a *caller's* bounds into a 400, and
 * wiring them in would put three unreachable telemetry errors into a public
 * contract whose only consumer is a widget that cannot act on any of them.
 *
 * The two halves are not independent the way the app's old publisher made them:
 * one response means an issues failure also costs the caller its throughput.
 * That is the accepted trade, because the caller renders its last good snapshot
 * on any failure — a widget never shows an error, it shows an honest age.
 * The *series* are the exception and degrade in place: a sparkline is a nicety
 * next to the scalars it sits under, so a timeseries read that fails leaves
 * `bucket_seconds` null and the points empty rather than costing the summary.
 */

/**
 * Latency baselines are a service-health signal the widgets do not render, and
 * loading them is a second warehouse round-trip per request. `toService` omits
 * the baseline fields entirely for a service it has no baseline for, which is
 * exactly the shape wanted here.
 */
const NO_BASELINES: ServiceBaselines = new Map()

const decodeExecuteRequest = Schema.decodeUnknownEffect(QueryEngineExecuteRequest)

/**
 * One group's buckets, oldest first, holes filled with zero.
 *
 * Counts, not rates: the client divides by `bucket_seconds` so that the
 * sparkline and the headline provably carry the same unit, and so a bucket
 * length it cannot make sense of drops the series instead of drawing counts as
 * if they were rates.
 */
const bucketCounts = (
	data: ReadonlyArray<{ readonly bucket: string; readonly series: Readonly<Record<string, number>> }>,
	group: string | undefined,
): ReadonlyArray<number> =>
	Arr.map(data, (point) => {
		// An ungrouped series carries exactly one key, whose name the engine
		// picks; naming it here would couple this file to that choice.
		const value = group === undefined ? Rec.values(point.series)[0] : point.series[group]
		return Number(value ?? 0)
	})

export const HttpV2WidgetSummaryLive = HttpApiBuilder.group(MapleApiV2, "widgetSummary", (handlers) =>
	Effect.gen(function* () {
		const readModels = yield* ErrorIssueReadModelsService
		const telemetry = yield* TelemetryReadService
		const queryEngine = yield* QueryEngineService

		return handlers.handle("retrieve", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				// One filter for the whole response, applied to all three reads. A
				// half filtered to staging next to a half that is not would render as
				// an error rate the traffic underneath it cannot produce.
				const deploymentEnv = query.deployment_environment
				// One clock read for the whole response. Two reads would let
				// the issues window and the throughput window describe times that do
				// not line up, which is the sort of skew a widget renders as a
				// contradiction between its two halves.
				const nowMs = yield* Clock.currentTimeMillis
				const issuesStartMs = Num.subtract(
					nowMs,
					Num.multiply(WIDGET_SUMMARY_ISSUES_WINDOW_SECONDS, 1000),
				)
				const throughputStartMs = Num.subtract(
					nowMs,
					Num.multiply(WIDGET_SUMMARY_THROUGHPUT_WINDOW_SECONDS, 1000),
				)

				const issues = readModels.listIssues(tenant.orgId, {
					actionable: true,
					sort: "severity",
					// Costs one extra warehouse round-trip, and drops alert-kind issues
					// — their synthetic fingerprints carry no environment. Both are
					// documented on `listIssues` and both are the right trade here: a
					// widget filtered to staging must not count production's issues.
					...Option.match(Option.fromUndefinedOr(deploymentEnv), {
						onNone: () => undefined,
						onSome: (deploymentEnv) => ({ deploymentEnv }),
					}),
					startTime: DateTime.formatIso(DateTime.makeUnsafe(issuesStartMs)),
					endTime: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
					limit: WIDGET_SUMMARY_ISSUE_LIMIT,
				})

				// Whole seconds: the catalog reads the hourly rollups, whose
				// Timestamp is a plain `DateTime` and rejects a fractional literal.
				const catalog = telemetry.serviceCatalog(
					tenant,
					{
						limit: WIDGET_SUMMARY_SERVICE_LIMIT,
						...Option.match(Option.fromUndefinedOr(deploymentEnv), {
							onNone: () => undefined,
							onSome: (deploymentEnv) => ({ deploymentEnvironment: deploymentEnv }),
						}),
					},
					{
						startTime: formatWarehouseDateTime(throughputStartMs),
						endTime: formatWarehouseDateTime(nowMs),
					},
					"v2WidgetSummaryServices",
				)

				const bucketSeconds = computeBucketSeconds(throughputStartMs, nowMs)
				const timeseries = (groupByService: boolean) =>
					decodeExecuteRequest({
						// Whole seconds, like the catalog: the series read the same rollups.
						startTime: formatWarehouseDateTime(throughputStartMs),
						endTime: formatWarehouseDateTime(nowMs),
						query: {
							kind: "timeseries",
							source: "traces",
							metric: "count",
							bucketSeconds,
							// Entry spans, the population `throughput_per_second` counts. It
							// also routes the read to the minutely rollup instead of a raw
							// scan of every span in the org. The runtime takes a list even
							// where the public parameter is one value.
							filters: {
								rootSpansOnly: true,
								...Option.match(Option.fromUndefinedOr(deploymentEnv), {
									onNone: () => undefined,
									onSome: (deploymentEnv) => ({ environments: [deploymentEnv] }),
								}),
							},
							...(groupByService
								? { groupBy: ["service"], seriesLimit: WIDGET_SUMMARY_SERIES_LIMIT }
								: undefined),
						},
					}).pipe(
						Effect.flatMap((request) => queryEngine.execute(tenant, request)),
						Effect.map((response) =>
							response.result.kind === "timeseries" ? response.result.data : [],
						),
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.as(Effect.logWarning("widget summary timeseries read failed", cause), []),
						),
					)

				// Independent reads; serially they summed to the widget's whole wait.
				const [issuesPage, serviceRows, grouped, total] = yield* Effect.all(
					[issues, catalog, timeseries(true), timeseries(false)],
					{ concurrency: "unbounded" },
				)
				// Null rather than the computed length when nothing came back: the
				// client divides its points by this, and a bucket length attached to
				// no points invites it to draw a unit it was never given.
				const seriesBucketSeconds = grouped.length > 0 || total.length > 0 ? bucketSeconds : null

				const rangeSeconds = WIDGET_SUMMARY_THROUGHPUT_WINDOW_SECONDS
				const services: ReadonlyArray<V2WidgetSummaryService> = Arr.map(serviceRows, (row) => {
					const service = toService(row, rangeSeconds, NO_BASELINES)
					return {
						name: service.name,
						throughput_per_second: service.throughput,
						error_rate: service.error_rate,
						p95_latency_ms: service.p95_latency_ms,
						points: bucketCounts(grouped, row.serviceName),
					}
				})

				return {
					object: "widget_summary" as const,
					schema_version: WIDGET_SUMMARY_SCHEMA_VERSION,
					generated_at: timestamp(DateTime.formatIso(DateTime.makeUnsafe(nowMs))),
					organization_id: tenant.orgId,
					deployment_environment: deploymentEnv ?? null,
					issues: {
						window_seconds: WIDGET_SUMMARY_ISSUES_WINDOW_SECONDS,
						has_more: issuesPage.nextCursor !== undefined,
						data: Arr.map(issuesPage.issues, (issue) => ({
							id: issue.id,
							exception_type: issue.exceptionType,
							error_label: issue.errorLabel,
							exception_message: issue.exceptionMessage,
							service_name: issue.serviceName,
							severity: issue.severity,
							occurrence_count: issue.occurrenceCount,
							last_seen_at: issue.lastSeenAt,
							is_regressed: issue.regressionCount > 0,
							has_open_incident: issue.hasOpenIncident,
						})),
					},
					throughput: {
						window_seconds: WIDGET_SUMMARY_THROUGHPUT_WINDOW_SECONDS,
						bucket_seconds: seriesBucketSeconds,
						services,
						total_points: bucketCounts(total, undefined),
					},
				}
			}),
		)
	}),
)
