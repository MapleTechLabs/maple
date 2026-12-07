import * as CH from "@maple/query-engine/ch"
import { parseClickHouseDateTime, type TimeBounds } from "../../../lib/time"
import { DateTime, Effect, Option, Schema, Array as Arr } from "effect"
import { localParams, queryRows, queryRowsIfTableExists } from "../../../data/local-query"
import { ServiceCatalogEntry, toCatalogEntry } from "../services/fetch"

// The service detail page's queries.

/** `ServiceOverview`: the header stats and where the chart starts; null when the service is quiet. */
export const Overview = Schema.NullOr(
	Schema.Struct({ stats: ServiceCatalogEntry, firstSeenMs: Schema.NullOr(Schema.Number) }),
)
export type Overview = typeof Overview.Type

export const OperationRow = Schema.Struct({
	spanName: Schema.String,
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
	errorCount: Schema.Number,
	estimatedErrorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
})
export type OperationRow = typeof OperationRow.Type

/** `SeriesPoint` (lib/chart-series.ts): one long-form (bucket, series, value) row. */
export const SeriesPoint = Schema.Struct({
	bucket: Schema.String,
	series: Schema.String,
	value: Schema.Number,
})
export type SeriesPoint = typeof SeriesPoint.Type

/** `GoldenSignalRow` (lib/golden-signals.ts): one warehouse bucket of entry-span signals. */
export const GoldenSignalRow = Schema.Struct({
	bucketMs: Schema.Number,
	count: Schema.Number,
	errorRate: Schema.Number,
	p50Ms: Schema.Number,
	p95Ms: Schema.Number,
	p99Ms: Schema.Number,
	apdexScore: Schema.Number,
})
export type GoldenSignalRow = typeof GoldenSignalRow.Type

/** The service's heaviest call stacks of one sample type in the window; null when it sent no profiles. */
export const ServiceProfile = Schema.NullOr(
	Schema.Struct({
		sampleType: Schema.String,
		sampleUnit: Schema.String,
		/** Every stack in the window, including those past the read's cap. */
		totalValue: Schema.Number,
		totalStacks: Schema.Number,
		/** The summed length of the profiled windows: CPU time over it is average cores. */
		durationNano: Schema.Number,
		stacks: Schema.Array(
			Schema.Struct({
				frames: Schema.Array(Schema.String),
				files: Schema.Array(Schema.String),
				lines: Schema.Array(Schema.Number),
				value: Schema.Number,
			}),
		),
	}),
)
export type ServiceProfile = typeof ServiceProfile.Type

/** Header stats from the catalog (merged t-digests) and the earliest entry span in the window. */
export const fetchOverview = (serviceName: string, bounds: TimeBounds, apiBase: string) =>
	Effect.gen(function* () {
		const params = localParams(bounds)
		const [catalogRows, overviewRows] = yield* Effect.all(
			[
				queryRows(CH.compile(CH.serviceCatalogQuery({ serviceName, limit: 1 }), params), apiBase),
				queryRows(CH.compile(CH.serviceOverviewQuery({ serviceName }), params), apiBase),
			],
			{ concurrency: "unbounded" },
		)
		const row = catalogRows[0]
		if (row === undefined) return null
		const firstSeenMs = Arr.reduce(overviewRows, null, (earliest: number | null, overview) => {
			const ms = parseClickHouseDateTime(DateTime.formatIso(overview.firstSeen))
			return ms !== null && (earliest === null || ms < earliest) ? ms : earliest
		})
		const overview: Overview = { stats: toCatalogEntry(row, 0), firstSeenMs }
		return overview
	})

export const fetchOperations = (serviceName: string, bounds: TimeBounds, apiBase: string) =>
	Effect.map(
		queryRows(
			CH.compile(CH.serviceOperationsSummaryQuery({ serviceName, limit: 25 }), localParams(bounds)),
			apiBase,
		),
		// A null average renders as legacy's null does: the empty value (`formatLatency`, `formatErrorRate`).
		(rows): ReadonlyArray<OperationRow> =>
			Arr.map(rows, (row) => ({
				...row,
				errorRate: row.errorRate ?? Number.NaN,
				avgDurationMs: row.avgDurationMs ?? Number.NaN,
			})),
	)

/** Per-bucket span counts for the top operations: the chart's `requests_per_sec` makes them a rate. */
export const fetchOperationsTimeseries = (
	serviceName: string,
	spanNames: ReadonlyArray<string>,
	bucketSeconds: number,
	bounds: TimeBounds,
	apiBase: string,
) =>
	Effect.map(
		queryRows(
			CH.compile(CH.serviceOperationsTimeseriesQuery({ serviceName, spanNames, bucketSeconds }), {
				...localParams(bounds),
				bucketSeconds,
			}),
			apiBase,
		),
		(rows): ReadonlyArray<SeriesPoint> =>
			Arr.map(rows, (row) => ({
				bucket: DateTime.formatIso(row.bucket),
				series: row.spanName,
				value: row.count,
			})),
	)

/** Latency, throughput, error rate and Apdex from the service's entry spans (`rootOnly`). */
export const fetchGoldenSignals = (
	serviceName: string,
	bucketSeconds: number,
	bounds: TimeBounds,
	apiBase: string,
) =>
	Effect.map(
		queryRows(
			CH.compile(
				CH.tracesTimeseriesQuery({
					metric: "count",
					needsSampling: false,
					allMetrics: true,
					serviceName,
					rootOnly: true,
					bucketSeconds,
				}),
				{ ...localParams(bounds), bucketSeconds },
			),
			apiBase,
		),
		(rows): ReadonlyArray<GoldenSignalRow> =>
			Arr.map(rows, (row) => ({
				bucketMs: DateTime.toEpochMillis(row.bucket),
				count: row.count,
				errorRate: row.errorRate,
				p50Ms: row.p50Duration,
				p95Ms: row.p95Duration,
				p99Ms: row.p99Duration,
				apdexScore: row.apdexScore,
			})),
	)

/** The sample type the page opens on: CPU when the service sends it, else its heaviest type. */
const PREFERRED_SAMPLE_TYPE = "cpu"

/**
 * The service's profile in the window: which sample types it sent, then the heaviest stacks of
 * one of them. Null when it sent none, which is every service without a profiler.
 */
export const fetchProfile = (serviceName: string, bounds: TimeBounds, apiBase: string) =>
	Effect.gen(function* () {
		const params = { ...localParams(bounds), serviceName }
		const types = yield* queryRowsIfTableExists(
			CH.compile(CH.profileSampleTypesQuery({ service: true }), params),
			apiBase,
		)
		const chosen = Arr.findFirst(types, (row) => row.sampleType === PREFERRED_SAMPLE_TYPE).pipe(
			Option.orElse(() => Arr.head(types)),
			Option.getOrNull,
		)
		if (chosen === null) return null
		const stacks = yield* queryRows(
			CH.compile(CH.profileStacksQuery({ service: true, unit: true }), {
				...params,
				sampleType: chosen.sampleType,
				sampleUnit: chosen.sampleUnit,
			}),
			apiBase,
		)
		const profile: ServiceProfile = {
			sampleType: chosen.sampleType,
			sampleUnit: chosen.sampleUnit,
			totalValue: Number(stacks[0]?.totalValue ?? 0),
			totalStacks: Number(stacks[0]?.totalStacks ?? 0),
			durationNano: Number(chosen.durationNano),
			stacks: Arr.map(stacks, (row) => ({
				frames: row.frames,
				files: row.files,
				lines: Arr.map(row.lines, Number),
				value: Number(row.value),
			})),
		}
		return profile
	})
