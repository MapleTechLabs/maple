import type { OrgId, TenantContext } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	type AnomalyDetectorSettingsRow,
	AnomalyDetectorStates,
	type AnomalyDetectorStateRow,
	AnomalyIncidents,
	type AnomalyIncidentRow,
} from "@maple/db/tables"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import type { EdgeCacheService } from "@maple/cache"
import { Array as Arr, DateTime, Effect, Option, Record, String as Str, Number as Num } from "effect"
import { issuesOwningHashes } from "@maple/backend-errors/issue-fingerprints"
import type { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	baselineHoursOfDay,
	blendGoldenHours,
	blendLogHours,
	capBusiestLogSeries,
	CURRENT_WINDOW_MINUTES,
	ERROR_SPIKE_MIN_COUNT,
	errorSpikeBaselineKey,
	excludeMaintenanceHours,
	maintenanceWindowsDropped,
	evaluateErrorSpike,
	evaluateGoldenSignals,
	evaluateLogVolume,
	goldenWindowFromHours,
	healthyErrorSpikeRecovery,
	isWatchedEnvironment,
	logWindowFromHours,
	rekeyedErrorSpikeBaselines,
	SENSITIVITY,
	windowBaseline,
	type AnomalyEvaluation,
	type BaselineExclusion,
	type ErrorSpikeBaselineEntry,
	type GoldenHour,
	type GoldenSignalSeries,
	type LogVolumeSeries,
} from "./detection"
import {
	isMissingRequestRollup,
	isMissingServiceOverviewMinutely,
} from "@maple/backend-core/warehouse/missing-table"
import { selectBaselineExclusions } from "../alert-maintenance-window-store"
import { hysteresisConfigFor } from "./hysteresis-config"
import { foldObservation } from "@maple/alerting-core/hysteresis"
import { attachKeyFor, type IncidentFingerprintEntry } from "./consolidation"
import {
	type AnomalyDbExecute,
	seriesKey,
	makePersistenceError,
	hourStartMs,
	HOUR_MS,
	NO_DATA_RESOLVE_MS,
	BASELINE_WINDOW_MS,
	SPIKE_WINDOW_MS,
	parseRowFingerprints,
} from "./incident-model"
import { parseMutedSignals } from "./settings"

/** The earliest hour a baseline window reads: 7 days back, shifted an hour earlier, straddling two hours. */
const BASELINE_LOOKBACK_MS = Num.sum(BASELINE_WINDOW_MS, Num.multiply(3, HOUR_MS))

/** Cap evaluated golden-signal/log series to the busiest N per org. */
const MAX_SERIES_PER_ORG = 200

/** Keeps the per-tick state hydration a bounded IN list on a busy org. */
const DETECTOR_STATE_FETCH_CHUNK = 500
const ERROR_SPIKE_BASELINE_CACHE_BUCKET = "anomaly-errbase"

/**
 * Read deadline for the cached 7-day baselines. A miss is a 300-400ms warehouse query, so
 * waiting out a queued read is cheaper; at the 40ms default ~1 read in 5 was lost (2026-10-25).
 */
const BASELINE_CACHE_READ_TIMEOUT_MS = 250

/** Edge-cache buckets for the cached 7-day matched-hours baselines (golden + logs). */
// v2: blobs hold the hours the blended windows read (h-2..h+1, 7d+3h back); v1 blobs lack them.
// v3: golden blobs count requests (Server/Consumer operations); v2 counted every root span.
const GOLDEN_BASELINE_CACHE_BUCKET = "anomaly-v3-goldenbase"
// Entry-point golden blobs, for clusters without the request rollup; never mixed with v3.
const GOLDEN_ENTRY_BASELINE_CACHE_BUCKET = "anomaly-v3-goldenbase-entry"

/** Where golden signals come from: requests, or entry points on a cluster without the request rollup. */
export type GoldenSource = "requests" | "entry"

/** Tags rows with the source they were read from. */
export const sourced =
	(source: GoldenSource) =>
	<A>(rows: A) => ({ source, rows })
const LOG_BASELINE_CACHE_BUCKET = "anomaly-v2-logbase"
const BASELINE_CACHE_TTL_S = 3_600

/** Cached as JSON, so hours are epoch ms rather than `DateTime.Utc`. */
interface GoldenBaselineRow {
	readonly hourMs: number
	readonly serviceName: string
	readonly deploymentEnv: string
	readonly requestCount: number
	readonly errorCount: number
	readonly p95Ms: number
}

interface LogBaselineRow {
	readonly hourMs: number
	readonly serviceName: string
	readonly deploymentEnv: string
	readonly errorLogCount: number
}

/** An org's three cached 7-day baselines, read before its detectors fan out. */
interface CachedBaselines {
	readonly key: string
	readonly golden: Option.Option<ReadonlyArray<GoldenBaselineRow>>
	readonly logs: Option.Option<ReadonlyArray<LogBaselineRow>>
	readonly errorSpikes: Option.Option<ReadonlyArray<ErrorSpikeBaselineEntry>>
}

export interface IncidentRuntime {
	row: AnomalyIncidentRow
	entries: IncidentFingerprintEntry[]
}

export const makeDetectorInputs = (
	dbExecute: AnomalyDbExecute,
	warehouse: WarehouseQueryService["Service"],
	edgeCache: EdgeCacheService["Service"],
	withOutboundPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
) => {
	/** A read that times out, is skipped or fails counts as a miss. */
	const readBaseline = <A>(bucket: string, key: string) =>
		withOutboundPermit(
			edgeCache.rawGetDetailed<ReadonlyArray<A>>(bucket, key, {
				readTimeoutMs: BASELINE_CACHE_READ_TIMEOUT_MS,
			}),
		).pipe(
			Effect.map((read) => read.value),
			Effect.orElseSucceed(() => Option.none<ReadonlyArray<A>>()),
		)

	/** The prefetched baseline, or compute it and cache it for the rest of the hour. */
	const baselineOrCompute = <A, E, R>(
		bucket: string,
		key: string,
		cached: Option.Option<ReadonlyArray<A>>,
		compute: Effect.Effect<ReadonlyArray<A>, E, R>,
	): Effect.Effect<ReadonlyArray<A>, E, R> =>
		Option.match(cached, {
			onSome: Effect.succeed,
			onNone: () =>
				compute.pipe(
					Effect.tap((rows) =>
						withOutboundPermit(edgeCache.rawPut(bucket, key, rows, BASELINE_CACHE_TTL_S)).pipe(
							Effect.ignore({ log: "Warn", message: "Anomaly baseline cache write failed" }),
						),
					),
				),
		})

	const readCachedBaselines = Effect.fn("AnomalyDetectionService.readCachedBaselines")(function* (
		orgId: OrgId,
		nowMs: number,
	) {
		const key = `${orgId}:${Num.divideUnsafe(hourStartMs(nowMs), HOUR_MS)}`
		const [golden, logs, errorSpikes] = yield* Effect.all(
			[
				readBaseline<GoldenBaselineRow>(GOLDEN_BASELINE_CACHE_BUCKET, key),
				readBaseline<LogBaselineRow>(LOG_BASELINE_CACHE_BUCKET, key),
				readBaseline<ErrorSpikeBaselineEntry>(ERROR_SPIKE_BASELINE_CACHE_BUCKET, key),
			],
			{ concurrency: 3 },
		)
		yield* Effect.annotateCurrentSpan({
			"maple.anomaly.baseline_hits": Num.sum(
				Num.sum(Number(Option.isSome(golden)), Number(Option.isSome(logs))),
				Number(Option.isSome(errorSpikes)),
			),
		})
		return { key, golden, logs, errorSpikes } satisfies CachedBaselines
	})

	interface HourRow {
		/** Epoch ms, not a `DateTime.Utc`: baseline rows are cached as JSON. */
		readonly hourMs: number
		readonly serviceName: string
		readonly deploymentEnv: string
	}

	/** Sealed hourly rows per series, keyed by hour, for `windowBaseline`. */
	const hoursBySeries = <R extends HourRow>(rows: ReadonlyArray<R>) => {
		const bySeries = new Map<string, Map<number, R>>()
		for (const row of rows) {
			const key = seriesKey(row)
			const hours = bySeries.get(key)
			if (hours) hours.set(row.hourMs, row)
			else bySeries.set(key, new Map([[row.hourMs, row]]))
		}
		return bySeries
	}

	/** The previous and in-progress hour per series, for sources read at hour grain. */
	const lastTwoHours = <R extends HourRow>(rows: ReadonlyArray<R>, currentHourStartMs: number) => {
		const bySeries = new Map<string, { previous?: R; inProgress?: R }>()
		for (const row of rows) {
			const key = seriesKey(row)
			const entry = bySeries.get(key) ?? {}
			if (row.hourMs >= currentHourStartMs) entry.inProgress = row
			else if (row.hourMs >= Num.subtract(currentHourStartMs, HOUR_MS)) entry.previous = row
			bySeries.set(key, entry)
		}
		return bySeries
	}

	const splitKey = (key: string) => {
		const [serviceName, deploymentEnv = ""] = Str.split("\u0000")(key)
		return { serviceName, deploymentEnv }
	}

	/**
	 * Request signals over the last 60 minutes. A cluster without the operations
	 * rollups reads the entry-point rollups instead, as its baseline does; one that
	 * has not applied `service_overview_minutely` either falls back to the hourly
	 * rollup: the in-progress hour plus the covered share of the previous one.
	 */
	/**
	 * The current window, read from `source` when it can be: requests fall back to entry points
	 * on a cluster without the request rollup. Returns the source it read.
	 */
	const fetchGoldenWindow = Effect.fn("AnomalyDetectionService.fetchGoldenWindow")(function* (
		tenant: TenantContext,
		nowMs: number,
		currentHourStartMs: number,
		source: GoldenSource,
	) {
		const windowParams = {
			orgId: tenant.orgId,
			startTime: formatWarehouseDateTime(
				Num.subtract(nowMs, Num.multiply(CURRENT_WINDOW_MINUTES, 60_000)),
			),
			endTime: formatWarehouseDateTime(nowMs),
		}
		const fromRequests = withOutboundPermit(
			warehouse.compiledQuery(tenant, CH.compile(CH.anomalyTraceSignalsWindowQuery(), windowParams), {
				profile: "list",
				context: "anomalyTraceSignalsCurrent",
			}),
		).pipe(Effect.map((rows) => new Map(Arr.map(rows, (r): [string, GoldenHour] => [seriesKey(r), r]))))
		const fromMinutes = Effect.suspend(() =>
			withOutboundPermit(
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.anomalyEntrySignalsWindowQuery(), windowParams),
					{ profile: "list", context: "anomalyEntrySignalsCurrent" },
				),
			).pipe(
				Effect.map((rows) => new Map(Arr.map(rows, (r): [string, GoldenHour] => [seriesKey(r), r]))),
			),
		)
		const fromHours = Effect.gen(function* () {
			yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
			const rows = yield* withOutboundPermit(
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.anomalyEntrySignalsQuery({}), {
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(Num.subtract(currentHourStartMs, HOUR_MS)),
						endTime: formatWarehouseDateTime(nowMs),
					}),
					{ profile: "list", context: "anomalyEntrySignalsCurrentHourly" },
				),
			)
			const twoHours = lastTwoHours(
				Arr.map(rows, (r) => ({ ...r, hourMs: DateTime.toEpochMillis(r.hour) })),
				currentHourStartMs,
			)
			return new Map(
				Arr.map([...twoHours], ([key, { previous, inProgress }]): [string, GoldenHour] => [
					key,
					goldenWindowFromHours(previous, inProgress, nowMs),
				]),
			)
		})
		const fromEntry = fromMinutes.pipe(
			Effect.catchIf(isMissingServiceOverviewMinutely, () => fromHours),
			Effect.map(sourced("entry")),
		)
		return yield* (
			source === "entry"
				? fromEntry
				: fromRequests.pipe(
						Effect.map(sourced("requests")),
						Effect.catchIf(isMissingRequestRollup, () => fromEntry),
					)
		).pipe(Effect.mapError(makePersistenceError))
	})

	const fetchGoldenSeries = Effect.fn("AnomalyDetectionService.fetchGoldenSeries")(function* (
		tenant: TenantContext,
		nowMs: number,
		currentHourStartMs: number,
		cached: CachedBaselines,
		exclusions: ReadonlyArray<BaselineExclusion>,
		watched: (deploymentEnv: string) => boolean,
	) {
		// The 7-day baseline only changes when the hour rolls over, so compute it
		// once per org per hour and share the blob from the edge cache. Only the
		// current window is fetched fresh each tick.
		const baselineParams = {
			orgId: tenant.orgId,
			startTime: formatWarehouseDateTime(Num.subtract(nowMs, BASELINE_LOOKBACK_MS)),
			endTime: formatWarehouseDateTime(currentHourStartMs),
		}
		const hoursOfDay = baselineHoursOfDay(nowMs)
		const sealedBaseline = <E, R>(
			rows: Effect.Effect<
				ReadonlyArray<Omit<GoldenBaselineRow, "hourMs"> & { readonly hour: DateTime.Utc }>,
				E,
				R
			>,
		) =>
			rows.pipe(
				// `Hour <= currentHourStart` includes the in-progress hour; drop it so
				// the cached blob is purely sealed baseline.
				Effect.map((rows) =>
					Arr.filter(
						Arr.map(rows, (r): GoldenBaselineRow => ({
							hourMs: DateTime.toEpochMillis(r.hour),
							serviceName: r.serviceName,
							deploymentEnv: r.deploymentEnv,
							requestCount: r.requestCount,
							errorCount: r.errorCount,
							p95Ms: r.p95Ms,
						})),
						(r) => r.hourMs < currentHourStartMs,
					),
				),
			)
		// A cluster without the request rollup reads entry points, cached apart, so the
		// first tick after it applies them reads requests on both sides.
		const entryBaseline = Effect.flatMap(
			readBaseline<GoldenBaselineRow>(GOLDEN_ENTRY_BASELINE_CACHE_BUCKET, cached.key),
			(entryCached) =>
				baselineOrCompute(
					GOLDEN_ENTRY_BASELINE_CACHE_BUCKET,
					cached.key,
					entryCached,
					Effect.suspend(() =>
						sealedBaseline(
							withOutboundPermit(
								warehouse.compiledQuery(
									tenant,
									CH.compile(CH.anomalyEntrySignalsQuery({ hoursOfDay }), baselineParams),
									{ profile: "list", context: "anomalyEntrySignalsBaseline" },
								),
							),
						),
					),
				),
		)
		const baseline = yield* baselineOrCompute(
			GOLDEN_BASELINE_CACHE_BUCKET,
			cached.key,
			cached.golden,
			Effect.suspend(() =>
				sealedBaseline(
					withOutboundPermit(
						warehouse.compiledQuery(
							tenant,
							CH.compile(CH.anomalyTraceSignalsQuery({ hoursOfDay }), baselineParams),
							{ profile: "list", context: "anomalyTraceSignalsBaseline" },
						),
					),
				),
			),
		).pipe(
			Effect.map(sourced("requests")),
			Effect.catchIf(isMissingRequestRollup, () => Effect.map(entryBaseline, sourced("entry"))),
			Effect.mapError(makePersistenceError),
		)
		const window = yield* fetchGoldenWindow(tenant, nowMs, currentHourStartMs, baseline.source)
		const current = window.rows
		// Both sides compare one definition: a missing minutely request rollup moves the baseline too.
		const baselineRows =
			window.source === baseline.source
				? baseline.rows
				: yield* entryBaseline.pipe(Effect.mapError(makePersistenceError))

		// Hours a maintenance window covered are left out, so planned spikes do not widen the baseline.
		const hours = hoursBySeries(excludeMaintenanceHours(baselineRows, exclusions))
		const unexcludedHours = exclusions.length === 0 ? hours : hoursBySeries(baselineRows)
		const series: GoldenSignalSeries[] = []
		for (const key of new Set([...current.keys(), ...hours.keys()])) {
			const { serviceName, deploymentEnv } = splitKey(key)
			if (!watched(deploymentEnv)) continue
			const windows = windowBaseline(hours.get(key) ?? new Map(), nowMs, blendGoldenHours)
			const cur = current.get(key)
			series.push({
				serviceName,
				deploymentEnv,
				current: {
					requestCount: cur?.requestCount ?? 0,
					errorCount: cur?.errorCount ?? 0,
					p95Ms: cur?.p95Ms ?? 0,
				},
				baseline: windows.all,
				sameTime: windows.sameTime,
				maintenanceWindows:
					hours === unexcludedHours
						? 0
						: maintenanceWindowsDropped(
								unexcludedHours.get(key) ?? new Map(),
								hours.get(key) ?? new Map(),
								nowMs,
							),
			})
		}
		// Bound per-org work to the busiest series.
		return series
			.sort((a, b) =>
				Num.subtract(
					Num.max(b.current.requestCount, b.baseline.length),
					Num.max(a.current.requestCount, a.baseline.length),
				),
			)
			.slice(0, MAX_SERIES_PER_ORG)
	})

	const fetchLogSeries = Effect.fn("AnomalyDetectionService.fetchLogSeries")(function* (
		tenant: TenantContext,
		nowMs: number,
		currentHourStartMs: number,
		cached: CachedBaselines,
		exclusions: ReadonlyArray<BaselineExclusion>,
		watched: (deploymentEnv: string) => boolean,
	) {
		// Same split as fetchGoldenSeries: cache the sealed 7-day baseline per hour.
		const baselineRows = yield* baselineOrCompute(
			LOG_BASELINE_CACHE_BUCKET,
			cached.key,
			cached.logs,
			Effect.gen(function* () {
				const compiled = CH.compile(
					CH.anomalyLogVolumeQuery({ hoursOfDay: baselineHoursOfDay(nowMs) }),
					{
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(Num.subtract(nowMs, BASELINE_LOOKBACK_MS)),
						endTime: formatWarehouseDateTime(currentHourStartMs),
					},
				)
				const rows = yield* withOutboundPermit(
					warehouse.compiledQuery(tenant, compiled, {
						profile: "list",
						context: "anomalyLogVolumeBaseline",
					}),
				).pipe(Effect.mapError(makePersistenceError))
				return Arr.filter(
					Arr.map(rows, (r) => ({
						hourMs: DateTime.toEpochMillis(r.hour),
						serviceName: r.serviceName,
						deploymentEnv: r.deploymentEnv,
						errorLogCount: r.errorLogCount,
					})),
					(r) => r.hourMs < currentHourStartMs,
				)
			}),
		)

		// Logs have no minute grain: the window is the in-progress hour plus the covered share of the previous one.
		const currentCompiled = CH.compile(CH.anomalyLogVolumeQuery({}), {
			orgId: tenant.orgId,
			startTime: formatWarehouseDateTime(Num.subtract(currentHourStartMs, HOUR_MS)),
			endTime: formatWarehouseDateTime(nowMs),
		})
		const currentRows = yield* withOutboundPermit(
			warehouse.compiledQuery(tenant, currentCompiled, {
				profile: "list",
				context: "anomalyLogVolumeCurrent",
			}),
		).pipe(Effect.mapError(makePersistenceError))
		const current = lastTwoHours(
			Arr.map(currentRows, (r) => ({
				hourMs: DateTime.toEpochMillis(r.hour),
				serviceName: r.serviceName,
				deploymentEnv: r.deploymentEnv,
				errorLogCount: r.errorLogCount,
			})),
			currentHourStartMs,
		)

		// Hours a maintenance window covered are left out, so planned spikes do not widen the baseline.
		const hours = hoursBySeries(excludeMaintenanceHours(baselineRows, exclusions))
		const series: LogVolumeSeries[] = []
		for (const key of new Set([...current.keys(), ...hours.keys()])) {
			const { serviceName, deploymentEnv } = splitKey(key)
			if (!watched(deploymentEnv)) continue
			const windows = windowBaseline(hours.get(key) ?? new Map(), nowMs, blendLogHours)
			const cur = current.get(key)
			series.push({
				serviceName,
				deploymentEnv,
				current: logWindowFromHours(cur?.previous, cur?.inProgress, nowMs),
				baseline: windows.all,
				sameTime: windows.sameTime,
			})
		}
		return capBusiestLogSeries(series, MAX_SERIES_PER_ORG)
	})

	const fetchErrorSpikes = Effect.fn("AnomalyDetectionService.fetchErrorSpikes")(function* (
		tenant: TenantContext,
		nowMs: number,
		cached: CachedBaselines,
		watched: (deploymentEnv: string) => boolean,
	) {
		const currentCompiled = CH.compile(CH.anomalyErrorSpikeCurrentQuery({}), {
			orgId: tenant.orgId,
			startTime: DateTime.makeUnsafe(Num.subtract(nowMs, SPIKE_WINDOW_MS)),
			endTime: DateTime.makeUnsafe(nowMs),
		})
		const currentRows = yield* withOutboundPermit(
			warehouse.compiledQuery(tenant, currentCompiled, {
				profile: "list",
				context: "anomalyErrorSpikeCurrent",
			}),
		).pipe(Effect.mapError(makePersistenceError))

		const observations = Arr.map(
			Arr.filter(currentRows, (r) => watched(r.deploymentEnv)),
			(r) => ({
				fingerprintHash: r.fingerprintHash,
				serviceName: r.serviceName,
				deploymentEnv: r.deploymentEnv,
				count: r.count,
			}),
		)

		if (observations.length === 0) {
			return {
				observations,
				baselineRows: Arr.empty<ErrorSpikeBaselineEntry>(),
				previousByHash: new Map<string, ReadonlyArray<string>>(),
			}
		}

		// The hashes a fingerprint version bump replaced: a re-keyed hash only has history since
		// the bump. A failed read costs that carry-over for one tick, never the evaluation.
		const windowStartMs = Num.subtract(nowMs, SPIKE_WINDOW_MS)
		const lineageCompiled = CH.compile(
			CH.errorFingerprintLineageQuery({
				fingerprintHashes: Arr.dedupe(Arr.map(observations, (o) => o.fingerprintHash)),
			}),
			{
				orgId: tenant.orgId,
				// Lineage rows are stamped with their minute; the window starts mid-minute.
				startTime: DateTime.startOf(DateTime.makeUnsafe(windowStartMs), "minute"),
				endTime: DateTime.makeUnsafe(nowMs),
			},
		)
		const lineage = yield* withOutboundPermit(
			warehouse.compiledQuery(tenant, lineageCompiled, {
				profile: "list",
				context: "anomalyErrorSpikeLineage",
			}),
		).pipe(
			Effect.catch((error) =>
				Effect.as(
					Effect.logWarning("Anomaly error spike lineage read failed").pipe(
						Effect.annotateLogs({ orgId: tenant.orgId, error: error.message }),
					),
					[],
				),
			),
		)
		const previousByHash = new Map(
			Arr.map(
				Record.toEntries(Arr.groupBy(lineage, (row) => row.fingerprintHash)),
				([hash, rows]) => [hash, Arr.map(rows, (row) => row.previousFingerprintHash)] as const,
			),
		)

		// The 7d baseline blob is expensive relative to the tick cadence, so it
		// is computed once per hour per org and shared from the edge cache (one query, one
		// blob — deliberately NOT the bucket cache, which fans out).
		const baselineRows = yield* baselineOrCompute(
			ERROR_SPIKE_BASELINE_CACHE_BUCKET,
			cached.key,
			cached.errorSpikes,
			Effect.gen(function* () {
				const baselineCompiled = CH.compile(CH.anomalyErrorSpikeBaselineQuery({}), {
					orgId: tenant.orgId,
					startTime: DateTime.makeUnsafe(Num.subtract(nowMs, BASELINE_WINDOW_MS)),
					endTime: DateTime.makeUnsafe(hourStartMs(nowMs)),
				})
				const rows = yield* withOutboundPermit(
					warehouse.compiledQuery(tenant, baselineCompiled, {
						profile: "list",
						context: "anomalyErrorSpikeBaseline",
					}),
				).pipe(Effect.mapError(makePersistenceError))
				return Arr.map(rows, (r): ErrorSpikeBaselineEntry => ({
					fingerprintHash: r.fingerprintHash,
					deploymentEnv: r.deploymentEnv,
					totalCount: r.totalCount,
					firstHourMs: DateTime.toEpochMillis(r.firstHour),
				}))
			}),
		)

		// Raw rows: the tick adds each hash's predecessors to its own.
		return { observations, baselineRows, previousByHash }
	})

	// Read and evaluate once per claim. Transaction retries clone this snapshot.
	const prepare = Effect.fnUntraced(function* (
		tenant: TenantContext,
		nowMs: number,
		settings: AnomalyDetectorSettingsRow,
	) {
		const orgId = tenant.orgId
		const muted = new Set(parseMutedSignals(settings.mutedSignalsJson))
		const sensitivity = SENSITIVITY[settings.sensitivity] ?? SENSITIVITY.normal
		const currentHourStartMs = hourStartMs(nowMs)
		const config = { sensitivity }
		// Non-production environments (staging, pr-123...) are skipped unless the org opted them in.
		const watched = (deploymentEnv: string) =>
			isWatchedEnvironment(deploymentEnv, settings.includedEnvironmentsJson)

		// Warm this org's route before the three-way fan-out. Deliberately here and
		// not at the outer per-org `Effect.forEach`: the route is per-org, so
		// warming at the outer level would resolve the wrong org's config.
		yield* warehouse.warmRoute(tenant)
		// Baseline reads go first: queued behind the fan-out's warehouse queries they
		// time out, and a timed-out read recomputes the 7-day scan.
		const cachedBaselines = yield* readCachedBaselines(orgId, nowMs)
		// One read of the maintenance occurrences that ran over the lookback.
		const exclusions = yield* dbExecute((db) =>
			selectBaselineExclusions(
				db,
				orgId,
				Num.subtract(nowMs, BASELINE_LOOKBACK_MS),
				currentHourStartMs,
			),
		)
		yield* Effect.annotateCurrentSpan({ "maple.anomaly.maintenance_exclusions": exclusions.length })
		const [goldenSeries, logSeries, spikes] = yield* Effect.all(
			[
				fetchGoldenSeries(tenant, nowMs, currentHourStartMs, cachedBaselines, exclusions, watched),
				fetchLogSeries(tenant, nowMs, currentHourStartMs, cachedBaselines, exclusions, watched),
				fetchErrorSpikes(tenant, nowMs, cachedBaselines, watched),
			],
			{ concurrency: 3 },
		)

		// Load state before evaluation: an opening floor suppresses noisy new
		// fingerprints, but an already-open fingerprint falling below that floor
		// is positive recovery evidence and must advance healthy hysteresis.
		// Only the open-incident slice is needed to *build* evaluations: the spike
		// branch below and the zero-count sweep both ignore rows whose
		// openIncidentId is null. Loading the whole org partition here read ~5.7k
		// rows per tick to use one; the rest is fetched by key once the evaluated
		// set is known.
		const openStateRows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyDetectorStates)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.openIncidentId.isNotNull()]),
			),
		)
		const stateByKey = new Map<string, AnomalyDetectorStateRow>(
			Arr.map(openStateRows, (row) => [row.detectorKey, row]),
		)

		// firstSeenAt per fingerprint so young issues stay with first_seen handling.
		const fingerprints = Arr.dedupe(Arr.map(spikes.observations, (o) => o.fingerprintHash))
		// Through aliases too: a spike on a merged-away hash belongs to the issue it was merged into.
		const owners = yield* dbExecute((db) => issuesOwningHashes(db, orgId, fingerprints))
		const issueFirstSeenAt = new Map(Arr.map([...owners], ([hash, owner]) => [hash, owner.firstSeenAt]))
		const issueIdByFingerprint = new Map(Arr.map([...owners], ([hash, owner]) => [hash, owner.issueId]))
		// Per hash, not per issue: a user can merge two live errors, and each keeps its own rate.
		const spikeBaselines = rekeyedErrorSpikeBaselines(
			spikes.observations,
			spikes.baselineRows,
			spikes.previousByHash,
		)

		const evaluations: AnomalyEvaluation[] = []
		for (const series of goldenSeries) {
			evaluations.push(...evaluateGoldenSignals(series, config))
		}
		for (const series of logSeries) {
			evaluations.push(evaluateLogVolume(series, config))
		}
		const spikeConfig = { sensitivity, issueFirstSeenAt, nowMs }
		const observedSpikeKeys = new Set<string>()
		for (const observation of spikes.observations) {
			const detectorKey = `error_spike:${observation.deploymentEnv}:${observation.fingerprintHash}`
			observedSpikeKeys.add(detectorKey)
			const baseline = spikeBaselines.get(
				errorSpikeBaselineKey(observation.fingerprintHash, observation.deploymentEnv),
			)
			const state = stateByKey.get(detectorKey)
			evaluations.push(
				state?.openIncidentId !== null &&
					state?.openIncidentId !== undefined &&
					observation.count < ERROR_SPIKE_MIN_COUNT
					? healthyErrorSpikeRecovery(
							observation,
							state.baselineMedian ?? Num.divideUnsafe(baseline?.totalCount ?? 0, 336),
							spikeConfig,
						)
					: evaluateErrorSpike(observation, baseline, spikeConfig),
			)
		}

		// A zero-count fingerprint is absent from the grouped warehouse result.
		// Synthesize it from persisted state so an open incident resolves after
		// three healthy ticks instead of freezing until the one-hour stale sweep.
		for (const state of openStateRows) {
			if (
				state.signalType !== "error_spike" ||
				state.fingerprintHash === null ||
				observedSpikeKeys.has(state.detectorKey) ||
				// An environment the org stopped watching is not a recovery; the no-data sweep closes it.
				!watched(state.deploymentEnv)
			) {
				continue
			}
			evaluations.push(
				healthyErrorSpikeRecovery(
					{
						fingerprintHash: state.fingerprintHash,
						serviceName: state.serviceName,
						deploymentEnv: state.deploymentEnv,
						count: 0,
					},
					state.baselineMedian ?? 0,
					spikeConfig,
				),
			)
		}

		const active = Arr.filter(evaluations, (e) => !muted.has(e.signalType))

		// Hydrate the states the decision loop below reads. The evaluated key set is
		// only knowable here, but it is bounded by the series actually observed, so
		// this is a primary-key lookup rather than an org-wide scan.
		const missingKeys = Arr.dedupe(
			Arr.flatMap(active, (e) => (stateByKey.has(e.detectorKey) ? [] : [e.detectorKey])),
		)
		yield* Effect.forEach(
			Arr.chunksOf(missingKeys, DETECTOR_STATE_FETCH_CHUNK),
			(chunk) =>
				dbExecute((db) =>
					db.run(
						PG.from(AnomalyDetectorStates)
							.select()
							.where(($) => [$.orgId.eq(orgId), PG.inList($.detectorKey, chunk)]),
					),
				).pipe(
					Effect.map((rows) => {
						for (const row of rows) stateByKey.set(row.detectorKey, row)
					}),
				),
			{ discard: true },
		)

		// Open incidents are kept current in memory through the sequential loop
		// so same-tick attaches and severity recomputes see each other.
		const openIncidentRows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.status.eq("open")]),
			),
		)
		const incidentById = new Map<string, IncidentRuntime>(
			Arr.map(openIncidentRows, (r) => [r.id, { row: r, entries: parseRowFingerprints(r) }]),
		)
		const incidentOnset = (row: AnomalyIncidentRow) =>
			Num.max(row.firstTriggeredAt, row.lastReopenedAt ?? 0)
		// Attach target per service+env: the most recently onset open spike incident.
		const openSpikeByServiceEnv = new Map<string, IncidentRuntime>()
		for (const runtime of incidentById.values()) {
			if (runtime.row.signalType !== "error_spike") continue
			const key = attachKeyFor(runtime.row.serviceName, runtime.row.deploymentEnv)
			const existing = openSpikeByServiceEnv.get(key)
			if (existing === undefined || incidentOnset(runtime.row) > incidentOnset(existing.row)) {
				openSpikeByServiceEnv.set(key, runtime)
			}
		}

		interface PendingDecision {
			readonly evaluation: AnomalyEvaluation
			readonly state: AnomalyDetectorStateRow | undefined
			readonly transition: "open" | "continue" | "resolve" | "noop"
			readonly consecutiveBreaches: number
			readonly consecutiveHealthy: number
		}

		const decisions: PendingDecision[] = yield* Effect.forEach(active, (evaluation) => {
			const state = stateByKey.get(evaluation.detectorKey)
			// Breaches either side of a gap (no traffic, or no rule covering the series) are not consecutive.
			const isAfterGap =
				state !== undefined && Num.subtract(nowMs, state.lastEvaluatedAt ?? 0) > NO_DATA_RESOLVE_MS
			return foldObservation(
				{
					consecutiveBreaches: isAfterGap ? 0 : (state?.consecutiveBreaches ?? 0),
					consecutiveHealthy: state?.consecutiveHealthy ?? 0,
					incidentOpen: (state?.openIncidentId ?? null) !== null,
					lastResolvedAtMs: state?.lastResolvedAt ?? null,
				},
				evaluation.status,
				// A flapping incident holds open longer before it resolves (and can page again).
				hysteresisConfigFor(
					evaluation.signalType,
					state?.openIncidentId != null
						? (incidentById.get(state.openIncidentId)?.row.reopenCount ?? 0)
						: 0,
				),
				nowMs,
			).pipe(Effect.map((outcome) => ({ evaluation, state, ...outcome })))
		})

		// Opens run first (strongest deviation first) so the lead fingerprint
		// creates the incident and co-onset fingerprints attach to it within
		// the same tick. Page-storm guard: new/reopened incidents draw from a
		// per-tick budget; attaches are free. Capped-out series keep their
		// breach counters and open on a later tick if still anomalous.
		const openDecisions = Arr.filter(decisions, (d) => d.transition === "open").sort((a, b) => {
			if (a.evaluation.severity !== b.evaluation.severity) {
				return a.evaluation.severity === "critical" ? -1 : 1
			}
			const ratioA =
				a.evaluation.threshold > 0 ? Num.divideUnsafe(a.evaluation.value, a.evaluation.threshold) : 0
			const ratioB =
				b.evaluation.threshold > 0 ? Num.divideUnsafe(b.evaluation.value, b.evaluation.threshold) : 0
			return Num.subtract(ratioB, ratioA)
		})
		const orderedDecisions = [...openDecisions, ...Arr.filter(decisions, (d) => d.transition !== "open")]

		return { orderedDecisions, issueIdByFingerprint, incidentById, openSpikeByServiceEnv }
	})
	return { prepare, fetchGoldenWindow }
}
