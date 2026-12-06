import { randomUUID } from "node:crypto"
import {
	AnomalyDetectorSettingsDocument,
	type AnomalyDetectorSettingsUpdateRequest,
	AnomalyIncidentDocument,
	AnomalyIncidentFingerprint,
	AnomalyIncidentNotFoundError,
	AnomalyIncidentsListResponse,
	AnomalyIncidentTimeseriesResponse,
	AnomalyLinkedIssueNotFoundError,
	AnomalyTimeseriesBucket,
	type AnomalyIncidentId,
	type AnomalyIncidentSeverity,
	type AnomalyIncidentStatus,
	AnomalyPersistenceError,
	AnomalySignalType,
	type AnomalyTimeseriesUnit,
	type ErrorIssueId,
	ErrorIssueId as ErrorIssueIdSchema,
	type OrgId,
	OrgId as OrgIdSchema,
	type UserId,
	UserId as UserIdSchema,
	type WarehouseReadError,
	type TenantContext,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AnomalyDetectorSettings,
	type AnomalyDetectorSettingsRow,
	AnomalyDetectorStates,
	type AnomalyDetectorStateRow,
	AnomalyIncidents,
	type AnomalyIncidentRow,
	ErrorIssues,
	OrgClickHouseSettings,
	OrgIngestKeys,
} from "@maple/db/tables"
import { CH, parseWarehouseDateTime, formatWarehouseDateTime } from "@maple/query-engine"
import { EdgeCacheService } from "@maple/cache"
import { runWarehouseOrgTurn } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	MutableHashMap,
	Option,
	Record,
	Ref,
	Schema,
	Semaphore,
	String as Str,
} from "effect"
import { isTriageSkipReason, maybeEnqueueTriage } from "@maple/backend/services/errors/ai-triage-enqueue"
import { issuesOwningHashes } from "@maple/backend/services/errors/issue-fingerprints"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { transitionRow } from "@maple/backend/platform/transition-row"
import { timestampMs } from "@maple/backend/platform/time"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import {
	baselineHoursOfDay,
	blendGoldenHours,
	blendLogHours,
	capBusiestLogSeries,
	CURRENT_WINDOW_MINUTES,
	ERROR_SPIKE_MIN_COUNT,
	errorSpikeBaselineKey,
	excludeMaintenanceHours,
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
} from "./anomaly/detection"
import { isMissingServiceOverviewMinutely } from "@maple/backend/services/warehouse/missing-table"
import { selectBaselineExclusions } from "./alert-maintenance-window-store"
import { issueSeverityFromAlert } from "@maple/backend/services/errors/severity-map"
import { batchDetectorStates, effectiveOtherStates } from "./anomaly/detector-state-batch"
import { rollingCountBuckets } from "./anomaly/rolling-counts"
import { hysteresisConfigFor } from "./anomaly/hysteresis-config"
import { foldObservation } from "@maple/alerting-core/hysteresis"
import {
	attachKeyFor,
	canAttach,
	headlineSeverity,
	markFingerprintResolved,
	parseFingerprints,
	REOPEN_WINDOW_MS,
	shouldReopen,
	upsertFingerprintEntry,
	type IncidentFingerprintEntry,
} from "./anomaly/consolidation"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const decodeIncidentIdSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.id)
const decodeMutedSignalResult = Schema.decodeUnknownResult(AnomalySignalType)
const decodeOrgIdSync = Schema.decodeUnknownSync(OrgIdSchema)
const decodeIsoSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.firstTriggeredAt)
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-anomaly")
const decodeIssueIdSync = Schema.decodeUnknownSync(ErrorIssueIdSchema)

const HOUR_MS = 60 * 60 * 1000
const BASELINE_WINDOW_MS = 7 * 24 * HOUR_MS
/** The earliest hour a baseline window reads: 7 days back, shifted an hour earlier, straddling two hours. */
const BASELINE_LOOKBACK_MS = BASELINE_WINDOW_MS + 3 * HOUR_MS
const SPIKE_WINDOW_MS = 30 * 60 * 1000
const MINUTE_MS = 60 * 1000
/** Org-level claim lock TTL — slightly under the 5-minute tick cadence. */
const ORG_LOCK_TTL_MS = 4 * 60 * 1000
const NO_DATA_RESOLVE_MS = 60 * 60 * 1000
const MAX_OPENS_PER_TICK = 10
/** Cap evaluated golden-signal/log series to the busiest N per org. */
const MAX_SERIES_PER_ORG = 200
const STATE_RETENTION_MS = 14 * 24 * HOUR_MS
/** Keeps the per-tick state hydration a bounded IN list on a busy org. */
const DETECTOR_STATE_FETCH_CHUNK = 500
const RETENTION_PHASE_EVERY_N_TICKS = 36
const TICK_CADENCE_MS = 5 * 60 * 1000
const ERROR_SPIKE_BASELINE_CACHE_BUCKET = "anomaly-errbase"
/**
 * Read deadline for the cached 7-day baselines. A miss is a 300-400ms warehouse query, so
 * waiting out a queued read is cheaper; at the 40ms default ~1 read in 5 was lost (2026-10-25).
 */
const BASELINE_CACHE_READ_TIMEOUT_MS = 250
/** Edge-cache buckets for the cached 7-day matched-hours baselines (golden + logs). */
// v2: blobs hold the hours the blended windows read (h-2..h+1, 7d+3h back); v1 blobs lack them.
const GOLDEN_BASELINE_CACHE_BUCKET = "anomaly-v2-goldenbase"
const LOG_BASELINE_CACHE_BUCKET = "anomaly-v2-logbase"
/** Active-org discovery window — covers the in-progress hour plus the prior one
 *  so an org that just started sending telemetry is picked up within a tick. */
const ANOMALY_ACTIVE_DISCOVERY_WINDOW_MS = 2 * HOUR_MS
/** Last-known active-org set. Lets discovery fail CLOSED (reuse the previous set)
 *  instead of evaluating every known org — the old fallback that turned a
 *  warehouse blip into a fan-out storm. See ErrorsService for the same pattern. */
const ANOMALY_ACTIVE_ORGS_CACHE_BUCKET = "anomaly-active-orgs"
const ANOMALY_ACTIVE_ORGS_CACHE_KEY = "active"
const ANOMALY_ACTIVE_ORGS_CACHE_TTL_S = 6 * 60 * 60
const BASELINE_CACHE_TTL_S = 60 * 60
/**
 * Warehouse queries and baseline cache I/O in flight at once across the whole tick.
 * The lane is its own invocation with six outbound connections; four leave two for
 * its Postgres pool. At 12 (4 orgs x 3 detectors) queries queued in the Worker for 20s.
 */
const ANOMALY_OUTBOUND_PERMITS = 4
export const makePersistenceError = makePersistenceErrorMapper(
	AnomalyPersistenceError,
	"Anomaly persistence failure",
)

/**
 * Adapt an incident row (jsonb -> unknown[]) to the JSON-string shape the pure
 * consolidation helpers operate on.
 */
const parseRowFingerprints = (row: AnomalyIncidentRow): IncidentFingerprintEntry[] =>
	parseFingerprints({
		detectorKey: row.detectorKey,
		fingerprintHash: row.fingerprintHash,
		errorIssueId: row.errorIssueId,
		severity: row.severity,
		openedValue: row.openedValue,
		lastObservedValue: row.lastObservedValue,
		firstTriggeredAt: row.firstTriggeredAt,
		fingerprintsJson: encodeJson(row.fingerprintsJson),
	})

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

interface AnomalyTickResult {
	readonly orgsProcessed: number
	readonly seriesEvaluated: number
	readonly incidentsOpened: number
	readonly incidentsAttached: number
	readonly incidentsReopened: number
	readonly incidentsContinued: number
	readonly incidentsResolved: number
	readonly orgFailures: number
}

/** One (service, environment, signal) group of incidents. */
export interface AnomalyServiceCountRow {
	readonly serviceName: string
	readonly deploymentEnv: string
	readonly signalType: AnomalySignalType
	readonly severity: AnomalyIncidentSeverity
	readonly incidentCount: number
	/** ISO-8601 UTC, from the group's max epoch-ms. */
	readonly lastTriggeredAt: string
}

export interface AnomalyDetectionServiceApi {
	readonly runTick: Effect.Effect<AnomalyTickResult, AnomalyPersistenceError>
	readonly listIncidents: (
		orgId: OrgId,
		opts: {
			readonly status?: AnomalyIncidentStatus
			readonly signalType?: AnomalySignalType
			readonly service?: string
			readonly deploymentEnv?: string
			readonly errorIssueId?: ErrorIssueId
			readonly startTime?: string
			readonly endTime?: string
			readonly limit?: number
			readonly offset?: number
		},
	) => Effect.Effect<AnomalyIncidentsListResponse, AnomalyPersistenceError>
	/**
	 * Incidents collapsed to one row per (service, environment, signal).
	 *
	 * Exists because the fleet-health surfaces need every open incident at once
	 * to shade per-service rows, which is a `GROUP BY`, not a page of a list.
	 */
	readonly countIncidentsByService: (
		orgId: OrgId,
		opts: { readonly status?: AnomalyIncidentStatus },
	) => Effect.Effect<ReadonlyArray<AnomalyServiceCountRow>, AnomalyPersistenceError>
	readonly getIncident: (
		orgId: OrgId,
		incidentId: AnomalyIncidentId,
	) => Effect.Effect<AnomalyIncidentDocument, AnomalyPersistenceError | AnomalyIncidentNotFoundError>
	readonly resolveIncidentManually: (
		orgId: OrgId,
		incidentId: AnomalyIncidentId,
	) => Effect.Effect<AnomalyIncidentDocument, AnomalyPersistenceError | AnomalyIncidentNotFoundError>
	readonly setIncidentIssue: (
		orgId: OrgId,
		incidentId: AnomalyIncidentId,
		issueId: ErrorIssueId | null,
	) => Effect.Effect<
		{ readonly incident: AnomalyIncidentDocument; readonly previousIssueId: ErrorIssueId | null },
		AnomalyPersistenceError | AnomalyIncidentNotFoundError | AnomalyLinkedIssueNotFoundError
	>
	readonly getIncidentTimeseries: (
		tenant: TenantContext,
		incidentId: AnomalyIncidentId,
		opts: { readonly startTime?: string; readonly endTime?: string },
	) => Effect.Effect<
		AnomalyIncidentTimeseriesResponse,
		AnomalyPersistenceError | AnomalyIncidentNotFoundError | WarehouseReadError
	>
	readonly getSettings: (
		orgId: OrgId,
	) => Effect.Effect<AnomalyDetectorSettingsDocument, AnomalyPersistenceError>
	readonly updateSettings: (
		orgId: OrgId,
		userId: UserId,
		request: AnomalyDetectorSettingsUpdateRequest,
	) => Effect.Effect<AnomalyDetectorSettingsDocument, AnomalyPersistenceError>
}

/** The settings columns an update writes: only the fields the request supplied, plus the audit pair. */
interface AnomalySettingsPatch {
	enabled?: AnomalyDetectorSettingsRow["enabled"]
	sensitivity?: AnomalyDetectorSettingsRow["sensitivity"]
	mutedSignalsJson?: AnomalyDetectorSettingsRow["mutedSignalsJson"]
	includedEnvironmentsJson?: AnomalyDetectorSettingsRow["includedEnvironmentsJson"]
	readonly updatedAt: number
	readonly updatedBy: AnomalyDetectorSettingsRow["updatedBy"]
}

const make: Effect.Effect<
	AnomalyDetectionServiceApi,
	never,
	Database | WarehouseQueryService | OrgClickHouseSettingsService | EdgeCacheService | InvestigationStarter
> = Effect.gen(function* () {
	const database = yield* Database
	const warehouse = yield* WarehouseQueryService
	const orgChSettings = yield* OrgClickHouseSettingsService
	const edgeCache = yield* EdgeCacheService
	// Starts the investigation agent when an incident opens (org opt-in).
	const starter = yield* InvestigationStarter

	const dbExecute = makeDbExecute(database, "AnomalyDetectionService", makePersistenceError)

	/**
	 * Tick-side resolve, guarded on the incident still being open (plus the reopen count or staleness
	 * the tick read). A manual resolve or an overlapping tick's reopen wins: false, nothing written.
	 */
	const resolveOpenIncident = (
		db: MapleDb,
		orgId: OrgId,
		incidentId: AnomalyIncidentRow["id"],
		set: Omit<Partial<AnomalyIncidentRow>, "status">,
		guard: { readonly reopenCount?: number; readonly triggeredBefore?: number },
	) =>
		transitionRow(
			{ table: "anomaly_incidents", id: incidentId, from: ["open"], to: "resolved" },
			(from) =>
				db.run(
					PG.update(AnomalyIncidents)
						.set({ ...set, status: "resolved" })
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(incidentId),
							$.status.in_(...from),
							...(guard.reopenCount === undefined
								? []
								: [$.reopenCount.eq(guard.reopenCount)]),
							...(guard.triggeredBefore === undefined
								? []
								: [$.lastTriggeredAt.lt(guard.triggeredBefore)]),
						])
						.returning("id"),
				),
		).pipe(
			Effect.as(true),
			Effect.catchTag("@maple/backend/TransitionConflictError", (conflict) =>
				Effect.logInfo("Skipped anomaly resolve: the incident changed since the tick read it").pipe(
					Effect.annotateLogs({ orgId, incidentId, message: conflict.message }),
					Effect.as(false),
				),
			),
		)

	// Built with the service, which the alerting lane builds once per invocation.
	const outboundPermits = yield* Semaphore.make(ANOMALY_OUTBOUND_PERMITS)
	const withOutboundPermit = <A, E, R>(effect: Effect.Effect<A, E, R>) => outboundPermits.withPermit(effect)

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
		const key = `${orgId}:${Math.floor(nowMs / HOUR_MS)}`
		const [golden, logs, errorSpikes] = yield* Effect.all(
			[
				readBaseline<GoldenBaselineRow>(GOLDEN_BASELINE_CACHE_BUCKET, key),
				readBaseline<LogBaselineRow>(LOG_BASELINE_CACHE_BUCKET, key),
				readBaseline<ErrorSpikeBaselineEntry>(ERROR_SPIKE_BASELINE_CACHE_BUCKET, key),
			],
			{ concurrency: 3 },
		)
		yield* Effect.annotateCurrentSpan({
			"maple.anomaly.baseline_hits":
				Number(Option.isSome(golden)) +
				Number(Option.isSome(logs)) +
				Number(Option.isSome(errorSpikes)),
		})
		return { key, golden, logs, errorSpikes } satisfies CachedBaselines
	})

	const isoFromEpoch = (ms: number) => decodeIsoSync(new Date(ms).toISOString())

	// The tick historically evaluated every org with an ingest key, scanning a
	// 7-day window for each — overwhelmingly idle orgs, which dominated Tinybird
	// CPU. Instead, run ONE cross-org scan of the recent hourly MVs (pinned to
	// managed Tinybird) and only evaluate orgs that produced telemetry. Idle orgs
	// have no series to evaluate. BYO-ClickHouse orgs are invisible to that scan
	// and are always evaluated. Fails CLOSED: if discovery errors, reuse the
	// last-known active set from cache (or just BYO if cold) rather than
	// evaluating every known org — the old fan-out amplified warehouse stress.

	const resolveActiveOrgs = Effect.fn("AnomalyDetectionService.resolveActiveOrgs")(function* (
		knownOrgs: ReadonlyArray<OrgId>,
		nowMs: number,
	) {
		yield* Effect.annotateCurrentSpan("maple.anomaly.known_orgs", knownOrgs.length)
		const byoRows = yield* dbExecute((db) =>
			db.run(PG.from(OrgClickHouseSettings).select("orgId").distinct()),
		).pipe(
			// Without the list this tick evaluates no BYO-ClickHouse org; say so instead of going quiet.
			Effect.tapError((error) =>
				Effect.logWarning("Anomaly BYO-ClickHouse org lookup failed").pipe(
					Effect.annotateLogs({ error: error.message }),
				),
			),
			Effect.orElseSucceed((): ReadonlyArray<{ readonly orgId: string }> => []),
		)
		const byo = new Set<string>(Arr.map(byoRows, (r) => r.orgId))

		const [routingOrg] = knownOrgs
		if (routingOrg === undefined) {
			yield* Effect.annotateCurrentSpan({
				"maple.anomaly.active_orgs": byo.size,
				"maple.anomaly.failed_closed": false,
			})
			return byo
		}

		const startTime = formatWarehouseDateTime(nowMs - ANOMALY_ACTIVE_DISCOVERY_WINDOW_MS)
		const routingTenant = systemTenant(routingOrg, SYSTEM_USER_ID)
		yield* warehouse.warmRoute(routingTenant)
		return yield* Effect.all(
			[
				warehouse.crossOrgQuery(
					routingTenant,
					CH.compile(CH.activeOrgsByTracesQuery(), { startTime }),
					{
						profile: "discovery",
						context: "anomalyActiveOrgsTraces",
						justification:
							"enumerate orgs with recent span aggregates so the anomaly tick skips idle orgs",
					},
				),
				warehouse.crossOrgQuery(
					routingTenant,
					CH.compile(CH.activeOrgsByLogsQuery(), { startTime }),
					{
						profile: "discovery",
						context: "anomalyActiveOrgsLogs",
						justification:
							"enumerate orgs with recent log aggregates so the anomaly tick skips idle orgs",
					},
				),
			],
			{ concurrency: 2 },
		).pipe(
			Effect.map(([tracesRows, logsRows]) => {
				const active = new Set<string>(byo)
				for (const row of [...tracesRows, ...logsRows]) {
					const orgId = row.orgId
					if (orgId !== "") active.add(orgId)
				}
				return active
			}),
			Effect.tap((active) =>
				Effect.annotateCurrentSpan({
					"maple.anomaly.active_orgs": active.size,
					"maple.anomaly.failed_closed": false,
				}),
			),
			// Cache the freshly-discovered set for reuse on a later discovery failure.
			Effect.tap((active) =>
				edgeCache
					.rawPut(
						ANOMALY_ACTIVE_ORGS_CACHE_BUCKET,
						ANOMALY_ACTIVE_ORGS_CACHE_KEY,
						[...active],
						ANOMALY_ACTIVE_ORGS_CACHE_TTL_S,
					)
					.pipe(Effect.ignore),
			),
			// Fail CLOSED on a genuine discovery failure: reuse the last-known active
			// set. Interrupts (isolate teardown) are NOT failures — re-raise them so
			// the tick cancels promptly instead of running the fallback.
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.gen(function* () {
							yield* Effect.logWarning(
								"Anomaly active-org discovery failed; reusing last-known active set",
							).pipe(Effect.annotateLogs({ error: summarizeCause(cause) }))
							const cached = yield* edgeCache
								.rawGet<ReadonlyArray<string>>(
									ANOMALY_ACTIVE_ORGS_CACHE_BUCKET,
									ANOMALY_ACTIVE_ORGS_CACHE_KEY,
								)
								.pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()))
							const active = new Set<string>(byo)
							for (const orgId of Option.getOrElse(cached, () => [] as ReadonlyArray<string>)) {
								active.add(orgId)
							}
							yield* Effect.annotateCurrentSpan({
								"maple.anomaly.active_orgs": active.size,
								"maple.anomaly.failed_closed": true,
							})
							return active
						}),
			),
		)
	})

	const parseMutedSignals = (raw: ReadonlyArray<string>): ReadonlyArray<AnomalySignalType> =>
		Arr.filterMap(raw, (value) => decodeMutedSignalResult(value))

	const settingsToDocument = (row: AnomalyDetectorSettingsRow): AnomalyDetectorSettingsDocument =>
		new AnomalyDetectorSettingsDocument({
			enabled: row.enabled,
			sensitivity: row.sensitivity,
			mutedSignals: parseMutedSignals(row.mutedSignalsJson),
			includedEnvironments: row.includedEnvironmentsJson,
			updatedAt: isoFromEpoch(row.updatedAt),
			updatedBy: row.updatedBy ?? null,
		})

	const loadSettingsRow = Effect.fn("AnomalyDetectionService.loadSettingsRow")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyDetectorSettings)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		return rows[0]
	})

	const ensureSettingsRow = Effect.fn("AnomalyDetectionService.ensureSettingsRow")(function* (
		orgId: OrgId,
		nowMs: number,
	) {
		const existing = yield* loadSettingsRow(orgId)
		if (existing != null) return existing
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(AnomalyDetectorSettings)
					.values({
						orgId,
						enabled: true,
						sensitivity: "normal",
						mutedSignalsJson: [],
						includedEnvironmentsJson: [],
						createdAt: nowMs,
						updatedAt: nowMs,
					})
					.onConflictDoNothing(),
			),
		)
		const refreshed = yield* loadSettingsRow(orgId)
		if (refreshed == null) {
			return yield* new AnomalyPersistenceError({ message: "Failed to create anomaly settings row" })
		}
		return refreshed
	})

	const getSettings: AnomalyDetectionServiceApi["getSettings"] = Effect.fn(
		"AnomalyDetectionService.getSettings",
	)(function* (orgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const nowMs = yield* Clock.currentTimeMillis
		const row = yield* ensureSettingsRow(orgId, nowMs)
		return settingsToDocument(row)
	})

	const updateSettings: AnomalyDetectionServiceApi["updateSettings"] = Effect.fn(
		"AnomalyDetectionService.updateSettings",
	)(function* (orgId, userId, request) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const nowMs = yield* Clock.currentTimeMillis
		const existing = yield* ensureSettingsRow(orgId, nowMs)
		// Only the supplied fields: writing back the rest of an earlier read would undo a concurrent PATCH.
		const next: AnomalySettingsPatch = {
			updatedAt: nowMs,
			updatedBy: userId,
		}
		if (request.enabled !== undefined) next.enabled = request.enabled
		if (request.sensitivity !== undefined) next.sensitivity = request.sensitivity
		if (request.mutedSignals !== undefined) next.mutedSignalsJson = request.mutedSignals
		if (request.includedEnvironments !== undefined)
			next.includedEnvironmentsJson = Arr.dedupe(request.includedEnvironments)
		yield* dbExecute((db) =>
			db.run(
				PG.update(AnomalyDetectorSettings)
					.set(next)
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
		const refreshed = yield* loadSettingsRow(orgId)
		return settingsToDocument(refreshed ?? { ...existing, ...next })
	})

	const incidentToDocument = (row: AnomalyIncidentRow): AnomalyIncidentDocument =>
		new AnomalyIncidentDocument({
			id: decodeIncidentIdSync(row.id),
			detectorKey: row.detectorKey,
			signalType: row.signalType,
			serviceName: row.serviceName,
			deploymentEnv: row.deploymentEnv,
			fingerprintHash: row.fingerprintHash ?? null,
			errorIssueId: row.errorIssueId ?? null,
			status: row.status,
			severity: row.severity,
			openedValue: row.openedValue,
			baselineMedian: row.baselineMedian,
			baselineSigma: row.baselineSigma,
			thresholdValue: row.thresholdValue,
			lastObservedValue: row.lastObservedValue,
			lastSampleCount: row.lastSampleCount,
			firstTriggeredAt: isoFromEpoch(row.firstTriggeredAt),
			lastTriggeredAt: isoFromEpoch(row.lastTriggeredAt),
			resolvedAt: row.resolvedAt === null ? null : isoFromEpoch(row.resolvedAt),
			resolveReason: row.resolveReason ?? null,
			triageStatus: row.triageStatus,
			fingerprints:
				row.fingerprintHash === null
					? []
					: Arr.map(
							parseRowFingerprints(row),
							(entry) =>
								new AnomalyIncidentFingerprint({
									fingerprintHash: entry.fingerprintHash,
									errorIssueId:
										entry.errorIssueId === null
											? null
											: decodeIssueIdSync(entry.errorIssueId),
									openedValue: entry.openedValue,
									lastValue: entry.lastValue,
									severity: entry.severity,
									attachedAt: isoFromEpoch(entry.attachedAt),
									resolvedAt:
										entry.resolvedAt === null ? null : isoFromEpoch(entry.resolvedAt),
								}),
						),
			reopenCount: row.reopenCount,
			lastReopenedAt: row.lastReopenedAt === null ? null : isoFromEpoch(row.lastReopenedAt),
		})

	const listIncidents: AnomalyDetectionServiceApi["listIncidents"] = Effect.fn(
		"AnomalyDetectionService.listIncidents",
	)(function* (orgId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						opts.status ? $.status.eq(opts.status) : undefined,
						opts.signalType ? $.signalType.eq(opts.signalType) : undefined,
						opts.service ? $.serviceName.eq(opts.service) : undefined,
						opts.deploymentEnv ? $.deploymentEnv.eq(opts.deploymentEnv) : undefined,
						// Consolidated incidents carry secondary issue links inside
						// fingerprintsJson; the issue page should surface those too.
						opts.errorIssueId
							? PG.or(
									$.errorIssueId.eq(opts.errorIssueId),
									// jsonb has no LIKE operator; substring-match its text form.
									PG.sql
										.cond`${$.fingerprintsJson}::text LIKE ${`%"${opts.errorIssueId}"%`}`,
								)
							: undefined,
						opts.startTime ? $.lastTriggeredAt.gte(timestampMs(opts.startTime)) : undefined,
						opts.endTime ? $.firstTriggeredAt.lte(timestampMs(opts.endTime)) : undefined,
					])
					.orderBy(["lastTriggeredAt", "desc"], ["id", "desc"])
					.limit(opts.limit ?? 100)
					.offset(opts.offset ?? 0),
			),
		)
		return new AnomalyIncidentsListResponse({ incidents: Arr.map(rows, incidentToDocument) })
	})

	const countIncidentsByService: AnomalyDetectionServiceApi["countIncidentsByService"] = Effect.fn(
		"AnomalyDetectionService.countIncidentsByService",
	)(function* (orgId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const status = opts.status ?? "open"
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select(($) => ({
						serviceName: $.serviceName,
						deploymentEnv: $.deploymentEnv,
						signalType: $.signalType,
						// Severity is a two-value ladder, so counting the critical rows
						// says exactly what the caller needs without ordering strings.
						criticalCount: PG.countIf($.severity.eq("critical")),
						incidentCount: PG.count(),
						lastTriggeredAt: PG.max($.lastTriggeredAt),
					}))
					.where(($) => [$.orgId.eq(orgId), $.status.eq(status)])
					.groupBy("serviceName", "deploymentEnv", "signalType"),
			),
		)
		yield* Effect.annotateCurrentSpan({ "result.groupCount": rows.length })
		return Arr.map(rows, (row) => ({
			serviceName: row.serviceName,
			deploymentEnv: row.deploymentEnv,
			signalType: row.signalType,
			severity: (row.criticalCount > 0 ? "critical" : "warning") satisfies AnomalyIncidentSeverity,
			incidentCount: row.incidentCount,
			// A group has at least one row, so max() is never null here.
			lastTriggeredAt: new Date(row.lastTriggeredAt ?? 0).toISOString(),
		}))
	})

	const requireIncidentRow = Effect.fn("AnomalyDetectionService.requireIncidentRow")(function* (
		orgId: OrgId,
		incidentId: AnomalyIncidentId,
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
					.limit(1),
			),
		)
		const row = rows[0]
		if (row === undefined) {
			return yield* new AnomalyIncidentNotFoundError({
				message: `No such anomaly incident: '${incidentId}'`,
				incidentId,
			})
		}
		return row
	})

	const getIncident: AnomalyDetectionServiceApi["getIncident"] = Effect.fn(
		"AnomalyDetectionService.getIncident",
	)(function* (orgId, incidentId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		return incidentToDocument(row)
	})

	const resolveIncidentManually: AnomalyDetectionServiceApi["resolveIncidentManually"] = Effect.fn(
		"AnomalyDetectionService.resolveIncidentManually",
	)(function* (orgId, incidentId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		if (row.status === "resolved") return incidentToDocument(row)
		const nowMs = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const updated = yield* db.run(
						PG.update(AnomalyIncidents)
							.set({
								status: "resolved",
								resolveReason: "manual",
								resolvedAt: nowMs,
								updatedAt: nowMs,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(incidentId),
								// Guard against a concurrent tick resolving first.
								$.status.eq("open"),
							])
							.returning("id"),
					)
					if (updated.length === 0) return
					// Detector-state consistency: clear the open pointer and start the
					// cooldown atomically with the incident resolve so the next tick
					// doesn't immediately re-open the series or observe a split write.
					// Matched on openIncidentId (not detectorKey) so every series feeding
					// a consolidated incident is cleared, and a newer incident's state is
					// never clobbered.
					yield* db.run(
						PG.update(AnomalyDetectorStates)
							.set({
								openIncidentId: null,
								lastResolvedAt: nowMs,
								lastIncidentId: incidentId,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								updatedAt: nowMs,
							})
							.where(($) => [$.orgId.eq(orgId), $.openIncidentId.eq(incidentId)]),
					)
				}),
			),
		)
		const refreshed = yield* requireIncidentRow(orgId, incidentId)
		return incidentToDocument(refreshed)
	})

	const setIncidentIssue: AnomalyDetectionServiceApi["setIncidentIssue"] = Effect.fn(
		"AnomalyDetectionService.setIncidentIssue",
	)(function* (orgId, incidentId, issueId) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.anomaly.incident_id": incidentId,
			"maple.issue.id": issueId ?? "(none)",
		})
		const row = yield* requireIncidentRow(orgId, incidentId)
		if (issueId !== null) {
			const issueRows = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("id")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)])
						.limit(1),
				),
			)
			if (issueRows.length === 0) {
				return yield* new AnomalyLinkedIssueNotFoundError({
					message: `No such error issue: '${issueId}'`,
					issueId,
				})
			}
		}
		const nowMs = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.update(AnomalyIncidents)
					.set({ errorIssueId: issueId, updatedAt: nowMs })
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)]),
			),
		)
		const refreshed = yield* requireIncidentRow(orgId, incidentId)
		return {
			incident: incidentToDocument(refreshed),
			previousIssueId: row.errorIssueId ?? null,
		}
	})

	/** Max chart window; matches the detector's own baseline horizon. */
	const TIMESERIES_MAX_WINDOW_MS = BASELINE_WINDOW_MS

	const getIncidentTimeseries: AnomalyDetectionServiceApi["getIncidentTimeseries"] = Effect.fn(
		"AnomalyDetectionService.getIncidentTimeseries",
	)(function* (tenant, incidentId, opts) {
		const orgId = tenant.orgId
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		const nowMs = yield* Clock.currentTimeMillis

		const defaultStart = row.firstTriggeredAt - 24 * HOUR_MS
		const defaultEnd = Math.min(nowMs, (row.resolvedAt ?? nowMs) + 2 * HOUR_MS)
		const requestedStart =
			opts.startTime !== undefined ? parseWarehouseDateTime(opts.startTime) : defaultStart
		const requestedEnd = opts.endTime !== undefined ? parseWarehouseDateTime(opts.endTime) : defaultEnd
		const endMs = Math.min(Number.isFinite(requestedEnd) ? requestedEnd : defaultEnd, nowMs)
		const startUnclamped = Number.isFinite(requestedStart) ? requestedStart : defaultStart
		const startMs = Math.max(
			startUnclamped < endMs ? startUnclamped : defaultStart,
			endMs - TIMESERIES_MAX_WINDOW_MS,
		)

		const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
		// The in-progress hour's point is the detector's own observation: the last 60 minutes.
		// It is drawn whenever the chart reaches now, even if that hour has no row yet.
		const isLiveBucket = (hourMs: number) => hourMs >= currentHourStartMs
		const reachesNow = endMs >= currentHourStartMs
		const sealedHours = <R extends { readonly hour: DateTime.Utc }>(rows: ReadonlyArray<R>) =>
			Arr.filter(rows, (r) => {
				const hourMs = DateTime.toEpochMillis(r.hour)
				return hourMs >= startMs && !isLiveBucket(hourMs)
			})

		const queryWindow = {
			orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
		}

		let unit: AnomalyTimeseriesUnit
		let bucketSeconds: number
		let buckets: AnomalyTimeseriesBucket[]

		if (row.signalType === "error_spike") {
			unit = "count_per_30m"
			bucketSeconds = TICK_CADENCE_MS / 1000
			// The incident threshold belongs to the primary fingerprint. Charting
			// all service errors against that one threshold is mathematically
			// invalid for consolidated incidents, so keep this series exact.
			const compiled = CH.compile(CH.anomalyErrorSpikeTimeseriesQuery(), {
				...queryWindow,
				// Include the preceding window so the first displayed point has
				// a complete rolling 30-minute value.
				startTime: DateTime.makeUnsafe(startMs - SPIKE_WINDOW_MS),
				fingerprintHash: row.fingerprintHash ?? "0",
				deploymentEnv: row.deploymentEnv,
				bucketSeconds,
			})
			const rows = yield* warehouse.compiledQuery(tenant, compiled, {
				profile: "list",
				context: "anomalyErrorSpikeTimeseries",
			})
			buckets = Arr.map(
				rollingCountBuckets(
					Arr.map(rows, (r) => ({
						bucketMs: DateTime.toEpochMillis(r.bucket),
						count: r.count,
					})),
					{
						startMs,
						endMs,
						stepMs: TICK_CADENCE_MS,
						windowMs: SPIKE_WINDOW_MS,
					},
				),
				(point) =>
					new AnomalyTimeseriesBucket({
						bucket: isoFromEpoch(point.bucketMs),
						value: point.count,
						sampleCount: point.count,
					}),
			)
		} else if (row.signalType === "log_volume") {
			unit = "per_minute"
			bucketSeconds = 3600
			const compiled = CH.compile(CH.anomalyLogVolumeTimeseriesQuery(), {
				...queryWindow,
				// From the hour before the first one drawn, so the in-progress point can blend in the previous hour.
				startTime: formatWarehouseDateTime(
					Math.floor(Math.min(startMs, currentHourStartMs) / HOUR_MS) * HOUR_MS - HOUR_MS,
				),
				serviceName: row.serviceName,
				deploymentEnv: row.deploymentEnv,
			})
			const rows = yield* warehouse.compiledQuery(tenant, compiled, {
				profile: "list",
				context: "anomalyLogVolumeTimeseries",
			})
			const byHour = new Map(Arr.map(rows, (r) => [DateTime.toEpochMillis(r.hour), r]))
			const logBucket = (hourMs: number, errorLogCount: number) =>
				new AnomalyTimeseriesBucket({
					bucket: isoFromEpoch(hourMs),
					value: errorLogCount / CURRENT_WINDOW_MINUTES,
					sampleCount: Math.round(errorLogCount),
				})
			buckets = [
				...Arr.map(sealedHours(rows), (r) =>
					logBucket(DateTime.toEpochMillis(r.hour), r.errorLogCount),
				),
				...(reachesNow
					? [
							logBucket(
								currentHourStartMs,
								logWindowFromHours(
									byHour.get(currentHourStartMs - HOUR_MS),
									byHour.get(currentHourStartMs),
									nowMs,
								).errorLogCount,
							),
						]
					: []),
			]
		} else {
			bucketSeconds = 3600
			const compiled = CH.compile(CH.anomalyTraceSignalTimeseriesQuery(), {
				...queryWindow,
				serviceName: row.serviceName,
				deploymentEnv: row.deploymentEnv,
			})
			const rows = yield* warehouse.compiledQuery(tenant, compiled, {
				profile: "list",
				context: "anomalyTraceSignalTimeseries",
			})
			const signalType = row.signalType
			unit =
				signalType === "error_rate"
					? "ratio"
					: signalType === "latency_p95"
						? "milliseconds"
						: "per_minute"
			// No minutely row means no traffic in the window: zero, as the detector sees it.
			const live: GoldenHour | undefined = reachesNow
				? ((yield* fetchGoldenWindow(tenant, nowMs, currentHourStartMs)).get(seriesKey(row)) ?? {
						requestCount: 0,
						errorCount: 0,
						p95Ms: 0,
					})
				: undefined
			const points: ReadonlyArray<readonly [number, GoldenHour]> = [
				...Arr.map(sealedHours(rows), (r): readonly [number, GoldenHour] => [
					DateTime.toEpochMillis(r.hour),
					r,
				]),
				...(live === undefined ? [] : [[currentHourStartMs, live] as const]),
			]
			buckets = Arr.map(points, ([hourMs, observed]) => {
				const { requestCount, errorCount, p95Ms } = observed
				const value =
					signalType === "error_rate"
						? requestCount > 0
							? errorCount / requestCount
							: 0
						: signalType === "latency_p95"
							? p95Ms
							: requestCount / CURRENT_WINDOW_MINUTES
				return new AnomalyTimeseriesBucket({
					bucket: isoFromEpoch(hourMs),
					value,
					sampleCount: Math.round(requestCount),
				})
			})
		}

		return new AnomalyIncidentTimeseriesResponse({
			signalType: row.signalType,
			unit,
			bucketSeconds,
			buckets,
			baselineMedian: row.baselineMedian,
			thresholdValue: row.thresholdValue,
		})
	})

	interface HourRow {
		/** Epoch ms, not a `DateTime.Utc`: baseline rows are cached as JSON. */
		readonly hourMs: number
		readonly serviceName: string
		readonly deploymentEnv: string
	}

	const seriesKey = (row: { readonly serviceName: string; readonly deploymentEnv: string }) =>
		`${row.serviceName}\u0000${row.deploymentEnv}`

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
			else if (row.hourMs >= currentHourStartMs - HOUR_MS) entry.previous = row
			bySeries.set(key, entry)
		}
		return bySeries
	}

	const splitKey = (key: string) => {
		const [serviceName, deploymentEnv = ""] = Str.split("\u0000")(key)
		return { serviceName, deploymentEnv }
	}

	/**
	 * Entry-point signals over the last 60 minutes. A cluster that has not applied
	 * `service_overview_minutely` yet falls back to the hourly rollup: the in-progress
	 * hour plus the covered share of the previous one.
	 */
	const fetchGoldenWindow = Effect.fn("AnomalyDetectionService.fetchGoldenWindow")(function* (
		tenant: TenantContext,
		nowMs: number,
		currentHourStartMs: number,
	) {
		const fromMinutes = withOutboundPermit(
			warehouse.compiledQuery(
				tenant,
				CH.compile(CH.anomalyTraceSignalsWindowQuery(), {
					orgId: tenant.orgId,
					startTime: formatWarehouseDateTime(nowMs - CURRENT_WINDOW_MINUTES * 60_000),
					endTime: formatWarehouseDateTime(nowMs),
				}),
				{ profile: "list", context: "anomalyTraceSignalsCurrent" },
			),
		).pipe(Effect.map((rows) => new Map(Arr.map(rows, (r): [string, GoldenHour] => [seriesKey(r), r]))))
		const fromHours = Effect.gen(function* () {
			yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
			const rows = yield* withOutboundPermit(
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.anomalyTraceSignalsQuery({}), {
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(currentHourStartMs - HOUR_MS),
						endTime: formatWarehouseDateTime(nowMs),
					}),
					{ profile: "list", context: "anomalyTraceSignalsCurrentHourly" },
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
		return yield* fromMinutes.pipe(
			Effect.catchIf(isMissingServiceOverviewMinutely, () => fromHours),
			Effect.mapError(makePersistenceError),
		)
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
		const baselineRows = yield* baselineOrCompute(
			GOLDEN_BASELINE_CACHE_BUCKET,
			cached.key,
			cached.golden,
			Effect.gen(function* () {
				const compiled = CH.compile(
					CH.anomalyTraceSignalsQuery({ hoursOfDay: baselineHoursOfDay(nowMs) }),
					{
						orgId: tenant.orgId,
						startTime: formatWarehouseDateTime(nowMs - BASELINE_LOOKBACK_MS),
						endTime: formatWarehouseDateTime(currentHourStartMs),
					},
				)
				const rows = yield* withOutboundPermit(
					warehouse.compiledQuery(tenant, compiled, {
						profile: "list",
						context: "anomalyTraceSignalsBaseline",
					}),
				).pipe(Effect.mapError(makePersistenceError))
				// `Hour <= currentHourStart` includes the in-progress hour; drop it so
				// the cached blob is purely sealed baseline.
				return Arr.filter(
					Arr.map(rows, (r) => ({
						hourMs: DateTime.toEpochMillis(r.hour),
						serviceName: r.serviceName,
						deploymentEnv: r.deploymentEnv,
						requestCount: r.requestCount,
						errorCount: r.errorCount,
						p95Ms: r.p95Ms,
					})),
					(r) => r.hourMs < currentHourStartMs,
				)
			}),
		)
		const current = yield* fetchGoldenWindow(tenant, nowMs, currentHourStartMs)

		// Hours a maintenance window covered are left out, so planned spikes do not widen the baseline.
		const hours = hoursBySeries(excludeMaintenanceHours(baselineRows, exclusions))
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
			})
		}
		// Bound per-org work to the busiest series.
		return series
			.sort(
				(a, b) =>
					Math.max(b.current.requestCount, b.baseline.length) -
					Math.max(a.current.requestCount, a.baseline.length),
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
						startTime: formatWarehouseDateTime(nowMs - BASELINE_LOOKBACK_MS),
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
			startTime: formatWarehouseDateTime(currentHourStartMs - HOUR_MS),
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
			startTime: DateTime.makeUnsafe(nowMs - SPIKE_WINDOW_MS),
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
		const windowStartMs = nowMs - SPIKE_WINDOW_MS
		const lineageCompiled = CH.compile(
			CH.errorFingerprintLineageQuery({
				fingerprintHashes: Arr.dedupe(Arr.map(observations, (o) => o.fingerprintHash)),
			}),
			{
				orgId: tenant.orgId,
				// Lineage rows are stamped with their minute; the window starts mid-minute.
				startTime: DateTime.makeUnsafe(windowStartMs - (windowStartMs % MINUTE_MS)),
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
					startTime: DateTime.makeUnsafe(nowMs - BASELINE_WINDOW_MS),
					endTime: DateTime.makeUnsafe(Math.floor(nowMs / HOUR_MS) * HOUR_MS),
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
				}))
			}),
		)

		// Raw rows: the tick adds each hash's predecessors to its own.
		return { observations, baselineRows, previousByHash }
	})

	const claimOrg = (orgId: OrgId, nowMs: number) =>
		dbExecute((db) =>
			db.run(
				PG.update(AnomalyDetectorSettings)
					.set({ lastTickAt: nowMs })
					.where(($) => [
						$.orgId.eq(orgId),
						PG.or($.lastTickAt.isNull(), $.lastTickAt.lt(nowMs - ORG_LOCK_TTL_MS)),
					])
					// The returned row is the claim: empty means another tick holds the lock.
					.returning("orgId"),
			),
		)

	/**
	 * Flush accumulated detector states as multi-row upserts.
	 *
	 * Replaces one `dbExecute` per evaluated series. `set` reads from `excluded.*`
	 * rather than per-row literals — with many rows in one statement there is no
	 * single literal to write, and `excluded` is the row the statement is
	 * currently conflicting on (same pattern as `error-tick-persistence.ts:302`).
	 *
	 * Dedupe and chunking live in `batchDetectorStates`, which is pure and tested.
	 *
	 * Chunks run concurrently: each is its own dial, and `batchDetectorStates`
	 * dedupes by `detectorKey` first, so no two chunks ever touch the same row and
	 * they cannot deadlock against each other. Bounded rather than unbounded
	 * because `processOrg` is itself already running at concurrency 4 — the cap is
	 * on connections to the same origin pool, not on this loop in isolation.
	 */
	const flushDetectorStates = Effect.fnUntraced(function* (
		db: MapleDb,
		writes: MutableHashMap.MutableHashMap<string, AnomalyDetectorStateRow>,
	) {
		yield* Effect.forEach(
			batchDetectorStates(Arr.map(Arr.fromIterable(writes), ([, row]) => row)),
			(chunk) =>
				db.run(
					PG.insertInto(AnomalyDetectorStates)
						.values(chunk)
						.onConflictDoUpdate({
							target: ["orgId", "detectorKey"],
							set: (_, excluded) => ({
								consecutiveBreaches: excluded.consecutiveBreaches,
								consecutiveHealthy: excluded.consecutiveHealthy,
								lastStatus: excluded.lastStatus,
								lastValue: excluded.lastValue,
								baselineMedian: excluded.baselineMedian,
								lastSampleCount: excluded.lastSampleCount,
								lastEvaluatedAt: excluded.lastEvaluatedAt,
								openIncidentId: excluded.openIncidentId,
								lastResolvedAt: excluded.lastResolvedAt,
								lastIncidentId: excluded.lastIncidentId,
								updatedAt: excluded.updatedAt,
							}),
						}),
				),
			{ discard: true },
		)
	})

	const newIncidentId = () => decodeIncidentIdSync(randomUUID())

	interface OrgTickStats {
		seriesEvaluated: number
		incidentsOpened: number
		incidentsAttached: number
		incidentsReopened: number
		incidentsContinued: number
		incidentsResolved: number
	}

	const processOrg = Effect.fn("AnomalyDetectionService.processOrg")(function* (
		orgId: OrgId,
		nowMs: number,
		runRetention: boolean,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.run_retention": runRetention })
		const stats: OrgTickStats = {
			seriesEvaluated: 0,
			incidentsOpened: 0,
			incidentsAttached: 0,
			incidentsReopened: 0,
			incidentsContinued: 0,
			incidentsResolved: 0,
		}

		const settings = yield* ensureSettingsRow(orgId, nowMs)
		if (!settings.enabled) return stats

		const claim = yield* claimOrg(orgId, nowMs)
		if (claim.length === 0) return stats

		const muted = new Set(parseMutedSignals(settings.mutedSignalsJson))
		const sensitivity = SENSITIVITY[settings.sensitivity] ?? SENSITIVITY.normal
		const tenant = systemTenant(orgId, SYSTEM_USER_ID)
		const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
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
			selectBaselineExclusions(db, orgId, nowMs - BASELINE_LOOKBACK_MS, currentHourStartMs),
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
							state.baselineMedian ?? (baseline?.totalCount ?? 0) / 336,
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
		stats.seriesEvaluated = active.length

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
		interface IncidentRuntime {
			row: AnomalyIncidentRow
			entries: IncidentFingerprintEntry[]
		}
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
			Math.max(row.firstTriggeredAt, row.lastReopenedAt ?? 0)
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
			return foldObservation(
				{
					consecutiveBreaches: state?.consecutiveBreaches ?? 0,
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
			const ratioA = a.evaluation.threshold > 0 ? a.evaluation.value / a.evaluation.threshold : 0
			const ratioB = b.evaluation.threshold > 0 ? b.evaluation.value / b.evaluation.threshold : 0
			return ratioB - ratioA
		})
		const orderedDecisions = [...openDecisions, ...Arr.filter(decisions, (d) => d.transition !== "open")]

		interface PendingTriage {
			readonly incidentId: AnomalyIncidentRow["id"]
			readonly errorIssueId: AnomalyIncidentRow["errorIssueId"]
			readonly evaluation: AnomalyEvaluation
		}

		// Persist all incident transitions and detector-state writes for this org in one
		// transaction so a mid-tick failure never leaves incidents and detector states diverged.
		// All attempt state is cloned inside the transaction callback so contention retries start
		// from the clean pre-transaction snapshot. AI triage enqueueing runs only after commit.
		const persisted =
			orderedDecisions.length === 0
				? {
						txStats: {
							incidentsOpened: 0,
							incidentsAttached: 0,
							incidentsReopened: 0,
							incidentsContinued: 0,
							incidentsResolved: 0,
						},
						pendingTriages: [] as ReadonlyArray<PendingTriage>,
					}
				: yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								// Lock the org claim row through commit and verify this tick still
								// owns it so a retried transaction from an older tick cannot
								// overwrite observations committed by a newer tick.
								const [claimRow] = yield* db.run(
									PG.from(AnomalyDetectorSettings)
										.select("lastTickAt")
										.where(($) => [$.orgId.eq(orgId)])
										.forUpdate()
										.limit(1),
								)
								if (claimRow === undefined || claimRow.lastTickAt !== nowMs) {
									return {
										txStats: {
											incidentsOpened: 0,
											incidentsAttached: 0,
											incidentsReopened: 0,
											incidentsContinued: 0,
											incidentsResolved: 0,
										},
										pendingTriages: [] as ReadonlyArray<PendingTriage>,
									}
								}
								const txStats = {
									incidentsOpened: 0,
									incidentsAttached: 0,
									incidentsReopened: 0,
									incidentsContinued: 0,
									incidentsResolved: 0,
								}
								let openBudget = MAX_OPENS_PER_TICK
								const txIncidentById = new Map<string, IncidentRuntime>()
								const txOpenSpikeByServiceEnv = new Map<string, IncidentRuntime>()
								for (const [id, runtime] of incidentById) {
									txIncidentById.set(id, {
										row: runtime.row,
										entries: [...runtime.entries],
									})
								}
								for (const [key, runtime] of openSpikeByServiceEnv) {
									const cloned = txIncidentById.get(runtime.row.id)
									if (cloned !== undefined) txOpenSpikeByServiceEnv.set(key, cloned)
								}
								const detectorStateWrites = MutableHashMap.empty<
									string,
									AnomalyDetectorStateRow
								>()
								const pendingTriages: PendingTriage[] = []

								yield* Effect.forEach(
									orderedDecisions,
									Effect.fnUntraced(function* (decision) {
										const { evaluation } = decision
										const transition = decision.transition

										let openIncidentId = decision.state?.openIncidentId ?? null
										// Epoch ms, as stored; the reopen-window arithmetic below reads it directly.
										let lastResolvedAt = decision.state?.lastResolvedAt ?? null
										let lastIncidentId = decision.state?.lastIncidentId ?? null

										if (transition === "open") {
											const errorIssueId =
												evaluation.fingerprintHash !== null
													? (issueIdByFingerprint.get(evaluation.fingerprintHash) ??
														null)
													: null
											let handled = false

											// 1) Attach: a co-onset error spike on a service that already has
											// an open spike incident is the same underlying event — fold it in
											// instead of opening (and triaging) a duplicate.
											if (
												evaluation.signalType === "error_spike" &&
												evaluation.fingerprintHash !== null
											) {
												const attachKey = attachKeyFor(
													evaluation.serviceName,
													evaluation.deploymentEnv,
												)
												const target = txOpenSpikeByServiceEnv.get(attachKey)
												if (
													target !== undefined &&
													canAttach(
														{
															firstTriggeredAt: target.row.firstTriggeredAt,
															lastReopenedAt: target.row.lastReopenedAt,
														},
														nowMs,
													)
												) {
													target.entries = upsertFingerprintEntry(target.entries, {
														fingerprintHash: evaluation.fingerprintHash,
														errorIssueId,
														detectorKey: evaluation.detectorKey,
														openedValue: evaluation.value,
														lastValue: evaluation.value,
														severity: evaluation.severity,
														attachedAt: nowMs,
														resolvedAt: null,
													})
													const severity = headlineSeverity(
														target.entries,
														target.row.severity,
													)
													const fingerprintsJson = target.entries
													const updated = yield* db.run(
														PG.update(AnomalyIncidents)
															.set({
																fingerprintsJson,
																severity,
																lastTriggeredAt: nowMs,
																updatedAt: nowMs,
															})
															.where(($) => [
																$.orgId.eq(orgId),
																$.id.eq(target.row.id),
																// A manual resolve may race the tick; never attach to
																// a resolved incident.
																$.status.eq("open"),
															])
															.returning("id"),
													)
													if (updated.length === 0) {
														txIncidentById.delete(target.row.id)
														txOpenSpikeByServiceEnv.delete(attachKey)
													} else {
														target.row = {
															...target.row,
															fingerprintsJson,
															severity,
															lastTriggeredAt: nowMs,
														}
														openIncidentId = target.row.id
														lastIncidentId = target.row.id
														txStats.incidentsAttached += 1
														handled = true
													}
												}
											}

											// 2) Reopen: a re-breach shortly after an auto-resolve is the same
											// event flapping — reopen the prior incident (keeping its triage
											// result) instead of inserting a duplicate row.
											if (
												!handled &&
												openBudget > 0 &&
												lastIncidentId !== null &&
												lastResolvedAt !== null &&
												nowMs - lastResolvedAt <= REOPEN_WINDOW_MS
											) {
												const reopenTargetId = lastIncidentId
												const priorRows = yield* db.run(
													PG.from(AnomalyIncidents)
														.select()
														.where(($) => [
															$.orgId.eq(orgId),
															$.id.eq(reopenTargetId),
														])
														.limit(1),
												)
												const prior = priorRows[0]
												if (
													prior !== undefined &&
													shouldReopen(prior, lastResolvedAt, nowMs)
												) {
													let entries = parseRowFingerprints(prior)
													if (evaluation.fingerprintHash !== null) {
														const existing = Arr.findFirst(
															entries,
															(e) =>
																e.fingerprintHash ===
																evaluation.fingerprintHash,
														)
														entries = upsertFingerprintEntry(entries, {
															fingerprintHash: evaluation.fingerprintHash,
															errorIssueId: Option.match(existing, {
																onNone: () => errorIssueId,
																onSome: (e) => e.errorIssueId ?? errorIssueId,
															}),
															detectorKey: evaluation.detectorKey,
															openedValue: Option.match(existing, {
																onNone: () => evaluation.value,
																onSome: (e) => e.openedValue,
															}),
															lastValue: evaluation.value,
															severity: evaluation.severity,
															attachedAt: Option.match(existing, {
																onNone: () => nowMs,
																onSome: (e) => e.attachedAt,
															}),
															resolvedAt: null,
														})
													}
													const severity = headlineSeverity(
														entries,
														evaluation.severity,
													)
													const fingerprintsJson = entries
													// The reopening series becomes the incident's primary — a
													// consolidated incident may be reopened by any of its
													// fingerprints, and `detectorKey` must point at a live one.
													const reopenSet = {
														status: "open" as const,
														resolveReason: null,
														resolvedAt: null,
														reopenCount: prior.reopenCount + 1,
														lastReopenedAt: nowMs,
														severity,
														lastObservedValue: evaluation.value,
														lastSampleCount: evaluation.sampleCount,
														lastTriggeredAt: nowMs,
														detectorKey: evaluation.detectorKey,
														fingerprintHash: evaluation.fingerprintHash,
														fingerprintsJson,
														updatedAt: nowMs,
													}
													const updated = yield* db.run(
														PG.update(AnomalyIncidents)
															.set(reopenSet)
															.where(($) => [
																$.orgId.eq(orgId),
																$.id.eq(prior.id),
																$.status.eq("resolved"),
															])
															.returning("id"),
													)
													if (updated.length !== 0) {
														const runtime: IncidentRuntime = {
															row: { ...prior, ...reopenSet },
															entries,
														}
														txIncidentById.set(prior.id, runtime)
														if (prior.signalType === "error_spike") {
															txOpenSpikeByServiceEnv.set(
																attachKeyFor(
																	prior.serviceName,
																	prior.deploymentEnv,
																),
																runtime,
															)
														}
														openIncidentId = prior.id
														lastIncidentId = prior.id
														openBudget -= 1
														txStats.incidentsReopened += 1
														handled = true
													}
												}
											}

											// 3) New incident.
											if (!handled && openBudget > 0) {
												const incidentId = newIncidentId()
												const entries: IncidentFingerprintEntry[] =
													evaluation.fingerprintHash !== null
														? [
																{
																	fingerprintHash:
																		evaluation.fingerprintHash,
																	errorIssueId,
																	detectorKey: evaluation.detectorKey,
																	openedValue: evaluation.value,
																	lastValue: evaluation.value,
																	severity: evaluation.severity,
																	attachedAt: nowMs,
																	resolvedAt: null,
																},
															]
														: []
												const insertValues = {
													id: incidentId,
													orgId,
													detectorKey: evaluation.detectorKey,
													signalType: evaluation.signalType,
													serviceName: evaluation.serviceName,
													deploymentEnv: evaluation.deploymentEnv,
													fingerprintHash: evaluation.fingerprintHash,
													errorIssueId,
													status: "open" as const,
													severity: evaluation.severity,
													openedValue: evaluation.value,
													baselineMedian: evaluation.baselineMedian,
													baselineSigma: evaluation.baselineSigma,
													thresholdValue: evaluation.threshold,
													lastObservedValue: evaluation.value,
													lastSampleCount: evaluation.sampleCount,
													firstTriggeredAt: nowMs,
													lastTriggeredAt: nowMs,
													triageStatus: "none" as const,
													dedupeKey: `${orgId}:${evaluation.detectorKey}`,
													fingerprintsJson: entries,
													reopenCount: 0,
													lastReopenedAt: null,
													createdAt: nowMs,
													updatedAt: nowMs,
												}
												// `anomaly_incidents_open_detector_idx` allows one open incident
												// per detector. The org claim is a bare TTL CAS, so a tick that
												// outruns ORG_LOCK_TTL_MS can overlap the next one and both can
												// reach here for the same detector; the loser must not create a
												// second incident or enqueue a second triage.
												const insertedIncident = yield* db.run(
													PG.insertInto(AnomalyIncidents)
														.values(insertValues)
														.onConflictDoNothing()
														.returning("id"),
												)
												if (insertedIncident.length === 0) {
													yield* Effect.logWarning(
														"Skipped duplicate anomaly incident open: another tick won the race",
													).pipe(
														Effect.annotateLogs({
															orgId,
															detectorKey: evaluation.detectorKey,
														}),
													)
													return
												}
												const runtime: IncidentRuntime = {
													row: {
														...insertValues,
														resolvedAt: null,
														resolveReason: null,
													},
													entries,
												}
												txIncidentById.set(incidentId, runtime)
												if (evaluation.signalType === "error_spike") {
													txOpenSpikeByServiceEnv.set(
														attachKeyFor(
															evaluation.serviceName,
															evaluation.deploymentEnv,
														),
														runtime,
													)
												}
												openIncidentId = incidentId
												lastIncidentId = incidentId
												openBudget -= 1
												txStats.incidentsOpened += 1
												// Defer AI auto-triage until after this transaction commits.
												pendingTriages.push({ incidentId, errorIssueId, evaluation })
											}
										} else if (transition === "continue" && openIncidentId !== null) {
											const incidentId = openIncidentId
											const runtime = txIncidentById.get(incidentId)
											if (runtime !== undefined && evaluation.fingerprintHash !== null) {
												const fingerprintHash = evaluation.fingerprintHash
												const existing = Arr.findFirst(
													runtime.entries,
													(e) => e.fingerprintHash === fingerprintHash,
												)
												runtime.entries = upsertFingerprintEntry(runtime.entries, {
													fingerprintHash,
													errorIssueId:
														Option.getOrNull(
															Option.flatMapNullishOr(
																existing,
																(e) => e.errorIssueId,
															),
														) ??
														issueIdByFingerprint.get(fingerprintHash) ??
														null,
													detectorKey: evaluation.detectorKey,
													openedValue: Option.match(existing, {
														onNone: () => evaluation.value,
														onSome: (e) => e.openedValue,
													}),
													lastValue: evaluation.value,
													severity: evaluation.severity,
													attachedAt: Option.match(existing, {
														onNone: () => nowMs,
														onSome: (e) => e.attachedAt,
													}),
													resolvedAt: null,
												})
											}
											const severity =
												runtime !== undefined && runtime.entries.length > 0
													? headlineSeverity(runtime.entries, evaluation.severity)
													: evaluation.severity
											const fingerprintsJson =
												runtime !== undefined ? runtime.entries : undefined
											// Only the primary series moves the headline value; an attached
											// fingerprint still bumps lastTriggeredAt (and severity) so the
											// no-data sweep can't resolve a still-firing shared incident.
											const isPrimary =
												runtime === undefined ||
												runtime.row.detectorKey === evaluation.detectorKey
											const continueSet = isPrimary
												? {
														lastObservedValue: evaluation.value,
														lastSampleCount: evaluation.sampleCount,
														severity,
														lastTriggeredAt: nowMs,
														updatedAt: nowMs,
														...(fingerprintsJson !== undefined
															? { fingerprintsJson }
															: undefined),
													}
												: {
														severity,
														lastTriggeredAt: nowMs,
														updatedAt: nowMs,
														...(fingerprintsJson !== undefined
															? { fingerprintsJson }
															: undefined),
													}
											const updated = yield* db.run(
												PG.update(AnomalyIncidents)
													.set(continueSet)
													.where(($) => [
														$.orgId.eq(orgId),
														$.id.eq(incidentId),
														// Guard against a manual resolve landing between the
														// state read and this update — never "continue" a
														// resolved incident.
														$.status.eq("open"),
													])
													.returning("id"),
											)
											if (updated.length === 0) {
												// Externally resolved (manual resolve raced the tick): drop the
												// pointer and start the cooldown locally so the state upsert
												// below doesn't re-point at the resolved incident.
												openIncidentId = null
												lastResolvedAt = nowMs
												lastIncidentId = incidentId
												txIncidentById.delete(incidentId)
											} else {
												if (runtime !== undefined) {
													runtime.row = { ...runtime.row, ...continueSet }
												}
												lastIncidentId = incidentId
												txStats.incidentsContinued += 1
											}
										} else if (
											transition === "noop" &&
											evaluation.status === "healthy" &&
											openIncidentId !== null
										) {
											const incidentId = openIncidentId
											const runtime = txIncidentById.get(incidentId)
											if (runtime !== undefined && evaluation.fingerprintHash !== null) {
												const existing = Arr.findFirst(
													runtime.entries,
													(entry) =>
														entry.fingerprintHash === evaluation.fingerprintHash,
												)
												if (Option.isSome(existing)) {
													runtime.entries = upsertFingerprintEntry(runtime.entries, {
														...existing.value,
														lastValue: evaluation.value,
													})
												}
											}
											const isPrimary =
												runtime === undefined ||
												runtime.row.detectorKey === evaluation.detectorKey
											const recoverySet = {
												updatedAt: nowMs,
												...(isPrimary
													? {
															lastObservedValue: evaluation.value,
															lastSampleCount: evaluation.sampleCount,
														}
													: undefined),
												...(runtime !== undefined && runtime.entries.length > 0
													? { fingerprintsJson: runtime.entries }
													: undefined),
											}
											const updated = yield* db.run(
												PG.update(AnomalyIncidents)
													.set(recoverySet)
													.where(($) => [
														$.orgId.eq(orgId),
														$.id.eq(incidentId),
														$.status.eq("open"),
													])
													.returning("id"),
											)
											if (updated.length === 0) {
												openIncidentId = null
												lastResolvedAt = nowMs
												lastIncidentId = incidentId
												txIncidentById.delete(incidentId)
											} else if (runtime !== undefined) {
												runtime.row = { ...runtime.row, ...recoverySet }
											}
										} else if (transition === "resolve" && openIncidentId !== null) {
											const incidentId = openIncidentId
											const runtime = txIncidentById.get(incidentId)
											if (runtime !== undefined && evaluation.fingerprintHash !== null) {
												const existing = Arr.findFirst(
													runtime.entries,
													(entry) =>
														entry.fingerprintHash === evaluation.fingerprintHash,
												)
												if (Option.isSome(existing)) {
													runtime.entries = upsertFingerprintEntry(runtime.entries, {
														...existing.value,
														lastValue: evaluation.value,
													})
												}
												runtime.entries = markFingerprintResolved(
													runtime.entries,
													evaluation.fingerprintHash,
													nowMs,
												)
											}
											const isPrimary =
												runtime === undefined ||
												runtime.row.detectorKey === evaluation.detectorKey
											// Refcount: a consolidated incident only resolves once no other
											// series still points at it.
											//
											// These rows are pre-tick truth. Detector-state writes are buffered
											// until `flushDetectorStates` runs after this loop, so a sibling that
											// already recovered earlier in this same pass still reads as pointing
											// here — and two siblings recovering in one tick would each see the
											// other and neither would close the incident. `effectiveOtherStates`
											// overlays the buffered writes to fix that, which is also why there is
											// no `LIMIT 1`: the one row it returned could be the very row the
											// overlay removes, hiding a genuinely live sibling behind it.
											const persistedOtherStates = yield* db.run(
												PG.from(AnomalyDetectorStates)
													// lastSampleCount is carried so the promotion below can write the
													// incident's `last_sample_count` from the promoted series' own count.
													.select("detectorKey", "fingerprintHash", "lastSampleCount")
													.where(($) => [
														$.orgId.eq(orgId),
														$.openIncidentId.eq(incidentId),
														$.detectorKey.neq(evaluation.detectorKey),
													]),
											)
											const otherStates = effectiveOtherStates({
												persisted: persistedOtherStates,
												pending: Arr.map(
													Arr.fromIterable(detectorStateWrites),
													([, row]) => row,
												),
												currentDetectorKey: evaluation.detectorKey,
												incidentId,
											})
											const [nextState] = otherStates
											let keepPointer = false
											if (nextState === undefined) {
												// A lost race leaves the row to its winner: a manual resolve drops the pointer, an
												// overlapping tick that kept it firing (continue or reopen) keeps it.
												const resolved = yield* resolveOpenIncident(
													db,
													orgId,
													incidentId,
													{
														resolveReason: "returned_to_baseline",
														resolvedAt: nowMs,
														...(isPrimary
															? {
																	lastObservedValue: evaluation.value,
																	lastSampleCount: evaluation.sampleCount,
																}
															: undefined),
														updatedAt: nowMs,
														...(runtime !== undefined && runtime.entries.length > 0
															? { fingerprintsJson: runtime.entries }
															: undefined),
													},
													runtime === undefined
														? {}
														: {
																reopenCount: runtime.row.reopenCount,
																triggeredBefore:
																	runtime.row.lastTriggeredAt + 1,
															},
												)
												if (resolved) {
													txStats.incidentsResolved += 1
												} else {
													const current = yield* db.run(
														PG.from(AnomalyIncidents)
															.select("status")
															.where(($) => [
																$.orgId.eq(orgId),
																$.id.eq(incidentId),
															])
															.limit(1),
													)
													keepPointer = current[0]?.status === "open"
												}
												// Still open means it stays this tick's attach target too.
												if (!keepPointer) {
													txIncidentById.delete(incidentId)
													if (
														runtime !== undefined &&
														runtime.row.signalType === "error_spike"
													) {
														const attachKey = attachKeyFor(
															runtime.row.serviceName,
															runtime.row.deploymentEnv,
														)
														if (
															txOpenSpikeByServiceEnv.get(attachKey) === runtime
														) {
															txOpenSpikeByServiceEnv.delete(attachKey)
														}
													}
												}
											} else {
												// Other fingerprints are still firing: the incident stays open.
												// If the departing series was the primary, promote a remaining
												// one — `detectorKey` must always point at a live series for the
												// continue branch and manual resolve to find it.
												const next = nextState
												const nextEntry =
													next.fingerprintHash === null || runtime === undefined
														? Option.none<IncidentFingerprintEntry>()
														: Arr.findFirst(
																runtime.entries,
																(entry) =>
																	entry.fingerprintHash ===
																	next.fingerprintHash,
															)
												const detachSet = {
													updatedAt: nowMs,
													...(runtime !== undefined && runtime.entries.length > 0
														? {
																fingerprintsJson: runtime.entries,
																severity: headlineSeverity(
																	runtime.entries,
																	runtime.row.severity,
																),
															}
														: undefined),
													...(isPrimary
														? {
																detectorKey: next.detectorKey,
																fingerprintHash: next.fingerprintHash,
																...(Option.isSome(nextEntry)
																	? {
																			lastObservedValue:
																				nextEntry.value.lastValue,
																			// The count comes from the promoted series' state row, not
																			// from the fingerprint entry: entries carry only a value.
																			lastSampleCount:
																				next.lastSampleCount ?? 0,
																		}
																	: undefined),
															}
														: undefined),
												}
												yield* db.run(
													PG.update(AnomalyIncidents)
														.set(detachSet)
														.where(($) => [
															$.orgId.eq(orgId),
															$.id.eq(incidentId),
															$.status.eq("open"),
														]),
												)
												if (runtime !== undefined) {
													runtime.row = { ...runtime.row, ...detachSet }
												}
											}
											if (!keepPointer) {
												openIncidentId = null
												lastResolvedAt = nowMs
											}
											lastIncidentId = incidentId
										}

										MutableHashMap.set(detectorStateWrites, evaluation.detectorKey, {
											orgId,
											detectorKey: evaluation.detectorKey,
											signalType: evaluation.signalType,
											serviceName: evaluation.serviceName,
											deploymentEnv: evaluation.deploymentEnv,
											fingerprintHash: evaluation.fingerprintHash,
											consecutiveBreaches: decision.consecutiveBreaches,
											consecutiveHealthy: decision.consecutiveHealthy,
											lastStatus: evaluation.status,
											lastValue: evaluation.value,
											baselineMedian: evaluation.baselineMedian,
											lastSampleCount: evaluation.sampleCount,
											lastEvaluatedAt: nowMs,
											openIncidentId,
											lastResolvedAt,
											lastIncidentId,
											updatedAt: nowMs,
										})
									}),
									{ discard: true },
								)

								yield* flushDetectorStates(db, detectorStateWrites)
								return { txStats, pendingTriages }
							}),
						),
					)

		stats.incidentsOpened += persisted.txStats.incidentsOpened
		stats.incidentsAttached += persisted.txStats.incidentsAttached
		stats.incidentsReopened += persisted.txStats.incidentsReopened
		stats.incidentsContinued += persisted.txStats.incidentsContinued
		stats.incidentsResolved += persisted.txStats.incidentsResolved

		// AI auto-triage (org opt-in) runs only after the incident + detector-state
		// transaction has committed. Also recover any open incidents left at
		// `triageStatus = "none"` (e.g. when a prior tick was interrupted at the lane
		// deadline between commit and triage enqueueing) so committed anomalies never
		// lose their automatic investigation.
		const TRIAGE_RECOVERY_WINDOW_MS = 15 * 60_000
		const TRIAGE_RECOVERY_LIMIT = 50
		const unTriagedRows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select(($) => ({
						id: $.id,
						errorIssueId: $.errorIssueId,
						signalType: $.signalType,
						serviceName: $.serviceName,
						deploymentEnv: $.deploymentEnv,
						fingerprintHash: $.fingerprintHash,
						severity: $.severity,
						openedValue: $.openedValue,
						thresholdValue: $.thresholdValue,
						firstTriggeredAt: $.firstTriggeredAt,
					}))
					.where(($) => [
						$.orgId.eq(orgId),
						$.status.eq("open"),
						$.triageStatus.eq("none"),
						$.createdAt.gte(nowMs - TRIAGE_RECOVERY_WINDOW_MS),
					])
					.orderBy(($) => [[$.createdAt, "asc"]])
					.limit(TRIAGE_RECOVERY_LIMIT),
			),
		)
		const triageQueue = new Map<
			AnomalyIncidentId,
			{
				readonly incidentId: AnomalyIncidentId
				readonly errorIssueId: ErrorIssueId | null
				readonly signalType: AnomalySignalType
				readonly serviceName: string
				readonly deploymentEnv: string
				readonly fingerprintHash: string | null
				readonly severity: AnomalyIncidentSeverity
				readonly observedValue: number
				readonly thresholdValue: number
				readonly startedAtMs: number
			}
		>()
		for (const item of persisted.pendingTriages) {
			triageQueue.set(item.incidentId, {
				incidentId: item.incidentId,
				errorIssueId: item.errorIssueId,
				signalType: item.evaluation.signalType,
				serviceName: item.evaluation.serviceName,
				deploymentEnv: item.evaluation.deploymentEnv,
				fingerprintHash: item.evaluation.fingerprintHash,
				severity: item.evaluation.severity,
				observedValue: item.evaluation.value,
				thresholdValue: item.evaluation.threshold,
				startedAtMs: nowMs,
			})
		}
		for (const row of unTriagedRows) {
			if (!triageQueue.has(row.id)) {
				triageQueue.set(row.id, {
					incidentId: row.id,
					errorIssueId: row.errorIssueId,
					signalType: row.signalType,
					serviceName: row.serviceName,
					deploymentEnv: row.deploymentEnv,
					fingerprintHash: row.fingerprintHash,
					severity: row.severity,
					observedValue: row.openedValue,
					thresholdValue: row.thresholdValue,
					startedAtMs: row.firstTriggeredAt,
				})
			}
		}
		yield* Effect.forEach(
			Array.from(triageQueue.values()),
			Effect.fnUntraced(function* (entry) {
				yield* Effect.gen(function* () {
					const triage = yield* maybeEnqueueTriage({
						orgId,
						incidentKind: "anomaly",
						incidentId: entry.incidentId,
						...(entry.errorIssueId == null ? undefined : { issueId: entry.errorIssueId }),
						context: {
							signalType: entry.signalType,
							serviceName: entry.serviceName,
							deploymentEnv: entry.deploymentEnv,
							fingerprintHash: entry.fingerprintHash,
							// Same two-scale mismatch as the alert path: unmapped, a `warning`
							// anomaly reached the snapshot as an unclassified incident.
							severity: issueSeverityFromAlert(entry.severity),
							observedValue: entry.observedValue,
							thresholdValue: entry.thresholdValue,
							startedAtMs: entry.startedAtMs,
						},
					}).pipe(
						Effect.provideService(Database, database),
						Effect.provideService(InvestigationStarter, starter),
					)
					// A gate skip is recorded as `skipped`, not left at `none`: the
					// incident was judged, and the hub should say so rather than
					// read as one automation never reached.
					const triageStatus = triage.enqueued
						? "pending"
						: isTriageSkipReason(triage.reason)
							? "skipped"
							: null
					if (triageStatus !== null) {
						yield* dbExecute((db) =>
							db.run(
								PG.update(AnomalyIncidents)
									.set({ triageStatus, updatedAt: nowMs })
									// Only from `none`: a run that already finished set its own status.
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(entry.incidentId),
										$.triageStatus.eq("none"),
									]),
							),
						)
					}
				}).pipe(
					// Isolate per-incident triage failures so one incident cannot block
					// triage enqueueing for remaining incidents in the same tick; any
					// incident left at `triage_status = 'none'` is recovered next tick.
					Effect.catchCauseIf(
						(cause) => !Cause.hasInterruptsOnly(cause),
						(cause) =>
							Effect.logWarning("Anomaly triage enqueue failed; will retry next tick").pipe(
								Effect.annotateLogs({
									orgId,
									incidentId: entry.incidentId,
									cause: Cause.pretty(cause),
								}),
							),
					),
				)
			}),
			{ discard: true },
		)

		// No-data sweep: open incidents whose series stopped reporting entirely
		// resolve after an hour of silence (mirrors ErrorsService auto-resolve).
		// Bounded per tick and executed in one transaction so incident resolution
		// and detector-state cleanup stay atomic.
		const NO_DATA_SWEEP_BATCH_LIMIT = 100
		const staleCutoff = nowMs - NO_DATA_RESOLVE_MS
		const resolvedStaleCount = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const staleIncidents = yield* db.run(
						PG.from(AnomalyIncidents)
							.select("id")
							.where(($) => [
								$.orgId.eq(orgId),
								$.status.eq("open"),
								$.lastTriggeredAt.lt(staleCutoff),
							])
							.orderBy(($) => [[$.lastTriggeredAt, "asc"]])
							.limit(NO_DATA_SWEEP_BATCH_LIMIT),
					)
					if (staleIncidents.length === 0) return 0
					const staleIds = Arr.map(staleIncidents, (incident) => incident.id)
					// Re-checks staleness and open status: an overlapping tick's continue or
					// reopen bumps lastTriggeredAt, and a manual resolve keeps its reason.
					const resolvedRows = yield* db.run(
						PG.update(AnomalyIncidents)
							.set({
								status: "resolved",
								resolveReason: "no_data",
								resolvedAt: nowMs,
								updatedAt: nowMs,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								PG.inList($.id, staleIds),
								$.status.eq("open"),
								$.lastTriggeredAt.lt(staleCutoff),
							])
							.returning("id"),
					)
					if (resolvedRows.length === 0) return 0
					const resolvedIds = Arr.map(resolvedRows, (row) => row.id)
					// Matched on openIncidentId so every series feeding a consolidated
					// incident is cleared, not just the primary.
					yield* db.run(
						PG.update(AnomalyDetectorStates)
							.set(($) => ({
								openIncidentId: null,
								lastResolvedAt: nowMs,
								lastIncidentId: $.openIncidentId,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								updatedAt: nowMs,
							}))
							.where(($) => [$.orgId.eq(orgId), $.openIncidentId.in_(...resolvedIds)]),
					)
					return resolvedRows.length
				}),
			),
		)
		stats.incidentsResolved += resolvedStaleCount

		if (runRetention) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AnomalyDetectorStates).where(($) => [
						$.orgId.eq(orgId),
						// Keep detector state for any incident still waiting in the bounded
						// no-data sweep until the sweep resolves it and clears openIncidentId.
						$.openIncidentId.isNull(),
						$.lastEvaluatedAt.lt(nowMs - STATE_RETENTION_MS),
					]),
				),
			)
		}

		return stats
	})

	const runTick: AnomalyDetectionServiceApi["runTick"] = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const runRetention = Math.floor(nowMs / TICK_CADENCE_MS) % RETENTION_PHASE_EVERY_N_TICKS === 0

		const ingestOrgs = yield* dbExecute((db) => db.run(PG.from(OrgIngestKeys).select("orgId").distinct()))
		const settingsOrgs = yield* dbExecute((db) =>
			db.run(PG.from(AnomalyDetectorSettings).select("orgId").distinct()),
		)
		const knownOrgs = new Set<OrgId>(
			Arr.map([...ingestOrgs, ...settingsOrgs], (r) => decodeOrgIdSync(r.orgId)),
		)

		// Orgs with an OPEN incident must be processed even when idle so the
		// no-data sweep (NO_DATA_RESOLVE_MS) can resolve incidents whose series
		// went silent.
		const openIncidentRows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select("orgId")
					.distinct()
					.where(($) => [$.status.eq("open")]),
			),
		)
		const mustProcess = new Set<OrgId>(Arr.map(openIncidentRows, (r) => decodeOrgIdSync(r.orgId)))
		const candidates = new Set<OrgId>([...knownOrgs, ...mustProcess])

		const activeOrgs = yield* resolveActiveOrgs([...candidates], nowMs)
		const orgsToProcess = Arr.filter(
			[...candidates],
			(org) => activeOrgs.has(org) || mustProcess.has(org),
		)

		// One batched read warms the org warehouse-config memo before the fan-out
		// below, so 4 concurrent fibers do not each miss it cold. Best-effort.
		yield* orgChSettings
			.primeRuntimeConfigs(orgsToProcess)
			.pipe(Effect.ignore({ log: "Warn", message: "Failed to prime anomaly tick runtime configs" }))

		const orgFailures = yield* Ref.make(0)
		const emptyStats = {
			seriesEvaluated: 0,
			incidentsOpened: 0,
			incidentsAttached: 0,
			incidentsReopened: 0,
			incidentsContinued: 0,
			incidentsResolved: 0,
		}
		const results = yield* Effect.forEach(
			orgsToProcess,
			(org) =>
				// A parked org is skipped; one bad org cannot fail the tick.
				runWarehouseOrgTurn(edgeCache, org, nowMs, processOrg(org, nowMs, runRetention), {
					skipped: emptyStats,
					failed: Ref.update(orgFailures, (n) => n + 1).pipe(Effect.as(emptyStats)),
					failureMessage: "Anomaly tick failed for org",
					skipMessage: "Skipping org with quarantined warehouse",
					gateLookup: withOutboundPermit,
				}),
			{ concurrency: 4 },
		)

		const totals = Arr.reduce(results, emptyStats, (acc, r) => ({
			seriesEvaluated: acc.seriesEvaluated + r.seriesEvaluated,
			incidentsOpened: acc.incidentsOpened + r.incidentsOpened,
			incidentsAttached: acc.incidentsAttached + r.incidentsAttached,
			incidentsReopened: acc.incidentsReopened + r.incidentsReopened,
			incidentsContinued: acc.incidentsContinued + r.incidentsContinued,
			incidentsResolved: acc.incidentsResolved + r.incidentsResolved,
		}))

		const failureCount = yield* Ref.get(orgFailures)
		yield* Effect.annotateCurrentSpan({
			"maple.anomaly.known_orgs": knownOrgs.size,
			"maple.anomaly.orgs_processed": orgsToProcess.length,
			"maple.anomaly.org_failures": failureCount,
			...totals,
		})

		return { orgsProcessed: orgsToProcess.length, orgFailures: failureCount, ...totals }
	}).pipe(Effect.withSpan("AnomalyDetectionService.runTick"))

	return AnomalyDetectionService.of({
		runTick,
		listIncidents,
		countIncidentsByService,
		getIncident,
		resolveIncidentManually,
		setIncidentIssue,
		getIncidentTimeseries,
		getSettings,
		updateSettings,
	})
})

export class AnomalyDetectionService extends Context.Service<
	AnomalyDetectionService,
	AnomalyDetectionServiceApi
>()("@maple/backend/services/AnomalyDetectionService", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				WarehouseQueryService.layer,
				OrgClickHouseSettingsService.layer,
				InvestigationStarter.layer,
			),
		),
	)
}
