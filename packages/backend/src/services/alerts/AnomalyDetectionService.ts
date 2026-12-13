import { randomUUID } from "node:crypto"
import {
	type AnomalyDetectorSettingsDocument,
	type AnomalyIncidentDocument,
	type AnomalyIncidentNotFoundError,
	type AnomalyIncidentsListResponse,
	type AnomalyIncidentTimeseriesResponse,
	type AnomalyLinkedIssueNotFoundError,
	type AnomalyPersistenceError,
	type AnomalySignalType,
	type AnomalyDetectorSettingsUpdateRequest,
	type AnomalyIncidentId,
	type AnomalyIncidentSeverity,
	type AnomalyIncidentStatus,
	type ErrorIssueId,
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
	AnomalyDetectorStates,
	type AnomalyDetectorStateRow,
	AnomalyIncidents,
	type AnomalyIncidentRow,
	OrgClickHouseSettings,
	OrgIngestKeys,
} from "@maple/db/tables"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { EdgeCacheService } from "@maple/cache"
import { runWarehouseOrgTurn } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	Context,
	Effect,
	Layer,
	MutableHashMap,
	Option,
	Ref,
	Semaphore,
	Schema,
} from "effect"
import { isTriageSkipReason, maybeEnqueueTriage } from "@maple/backend/services/errors/ai-triage-enqueue"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { transitionRow } from "@maple/backend/platform/transition-row"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import type { AnomalyEvaluation } from "./anomaly/detection"
import { issueSeverityFromAlert } from "@maple/backend/services/errors/severity-map"
import { batchDetectorStates, effectiveOtherStates } from "./anomaly/detector-state-batch"
import {
	attachKeyFor,
	canAttach,
	headlineSeverity,
	markFingerprintResolved,
	REOPEN_WINDOW_MS,
	shouldReopen,
	upsertFingerprintEntry,
	type IncidentFingerprintEntry,
} from "./anomaly/consolidation"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { systemTenant } from "@maple/backend/services/auth/system-tenant"
import {
	decodeIncidentIdSync,
	makePersistenceError,
	HOUR_MS,
	TICK_CADENCE_MS,
	parseRowFingerprints,
} from "./anomaly/incident-model"
import { makeAnomalySettings } from "./anomaly/settings"
import { makeDetectorInputs, type IncidentRuntime } from "./anomaly/detector-inputs"
import { makeIncidentOperations } from "./anomaly/incident-operations"

export { makePersistenceError } from "./anomaly/incident-model"

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgIdSchema)
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-anomaly")

/** Org-level claim lock TTL — slightly under the 5-minute tick cadence. */
const ORG_LOCK_TTL_MS = Num.multiply(Num.multiply(4, 60), 1000)
const NO_DATA_RESOLVE_MS = Num.multiply(Num.multiply(60, 60), 1000)
const MAX_OPENS_PER_TICK = 10

/**
 * Warehouse queries and baseline cache I/O in flight at once across the whole tick.
 * The lane is its own invocation with six outbound connections; four leave two for
 * its Postgres pool. At 12 (4 orgs x 3 detectors) queries queued in the Worker for 20s.
 */
const ANOMALY_OUTBOUND_PERMITS = 4
const STATE_RETENTION_MS = Num.multiply(Num.multiply(14, 24), HOUR_MS)
const RETENTION_PHASE_EVERY_N_TICKS = 36

/** Active-org discovery window — covers the in-progress hour plus the prior one
 *  so an org that just started sending telemetry is picked up within a tick. */
const ANOMALY_ACTIVE_DISCOVERY_WINDOW_MS = Num.multiply(2, HOUR_MS)

/** Last-known active-org set. Lets discovery fail CLOSED (reuse the previous set)
 *  instead of evaluating every known org — the old fallback that turned a
 *  warehouse blip into a fan-out storm. See ErrorsService for the same pattern. */
const ANOMALY_ACTIVE_ORGS_CACHE_BUCKET = "anomaly-active-orgs"
const ANOMALY_ACTIVE_ORGS_CACHE_KEY = "active"
const ANOMALY_ACTIVE_ORGS_CACHE_TTL_S = Num.multiply(Num.multiply(6, 60), 60)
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
							...(guard.reopenCount === undefined ? [] : [$.reopenCount.eq(guard.reopenCount)]),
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

	const { ensureSettingsRow, getSettings, updateSettings } = makeAnomalySettings(dbExecute)
	// One permit pool covers detector queries, cache I/O and quarantine lookups.
	const outboundPermits = yield* Semaphore.make(ANOMALY_OUTBOUND_PERMITS)
	const withOutboundPermit = <A, E, R>(effect: Effect.Effect<A, E, R>) => outboundPermits.withPermit(effect)
	const { prepare: prepareDetectorInputs, fetchGoldenWindow } = makeDetectorInputs(
		dbExecute,
		warehouse,
		edgeCache,
		withOutboundPermit,
	)
	const incidents = makeIncidentOperations(dbExecute, warehouse, fetchGoldenWindow)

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

		const startTime = formatWarehouseDateTime(Num.subtract(nowMs, ANOMALY_ACTIVE_DISCOVERY_WINDOW_MS))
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

	const claimOrg = (orgId: OrgId, nowMs: number) =>
		dbExecute((db) =>
			db.run(
				PG.update(AnomalyDetectorSettings)
					.set({ lastTickAt: nowMs })
					.where(($) => [
						$.orgId.eq(orgId),
						PG.or($.lastTickAt.isNull(), $.lastTickAt.lt(Num.subtract(nowMs, ORG_LOCK_TTL_MS))),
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

		const { orderedDecisions, issueIdByFingerprint, incidentById, openSpikeByServiceEnv } =
			yield* prepareDetectorInputs(systemTenant(orgId, SYSTEM_USER_ID), nowMs, settings)
		stats.seriesEvaluated = orderedDecisions.length

		interface PendingTriage {
			readonly incidentId: AnomalyIncidentRow["id"]
			readonly errorIssueId: AnomalyIncidentRow["errorIssueId"]
			readonly evaluation: AnomalyEvaluation
		}

		interface TxStats {
			incidentsOpened: number
			incidentsAttached: number
			incidentsReopened: number
			incidentsContinued: number
			incidentsResolved: number
		}

		interface PersistedDecisions {
			readonly txStats: TxStats
			readonly pendingTriages: ReadonlyArray<PendingTriage>
		}

		const emptyTxStats = (): TxStats => ({
			incidentsOpened: 0,
			incidentsAttached: 0,
			incidentsReopened: 0,
			incidentsContinued: 0,
			incidentsResolved: 0,
		})

		const emptyPersisted = (): PersistedDecisions => ({
			txStats: emptyTxStats(),
			pendingTriages: [],
		})

		// Persist all incident transitions and detector-state writes for this org in one
		// transaction so a mid-tick failure never leaves incidents and detector states diverged.
		// All attempt state is cloned inside the transaction callback so contention retries start
		// from the clean pre-transaction snapshot. AI triage enqueueing runs only after commit.
		const persisted: PersistedDecisions =
			orderedDecisions.length === 0
				? emptyPersisted()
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
									return emptyPersisted()
								}
								const txStats = emptyTxStats()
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
														txStats.incidentsAttached = Num.increment(
															txStats.incidentsAttached,
														)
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
												Num.subtract(nowMs, lastResolvedAt) <= REOPEN_WINDOW_MS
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
														reopenCount: Num.increment(prior.reopenCount),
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
														openBudget = Num.decrement(openBudget)
														txStats.incidentsReopened = Num.increment(
															txStats.incidentsReopened,
														)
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
												openBudget = Num.decrement(openBudget)
												txStats.incidentsOpened = Num.increment(
													txStats.incidentsOpened,
												)
												// Defer AI auto-triage until after this transaction commits.
												pendingTriages.push({ incidentId, errorIssueId, evaluation })
											}
										} else if (transition === "continue" && openIncidentId !== null) {
											const incidentId = openIncidentId
											const runtime = txIncidentById.get(incidentId)
											if (
												runtime !== undefined &&
												evaluation.fingerprintHash !== null
											) {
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
												txStats.incidentsContinued = Num.increment(
													txStats.incidentsContinued,
												)
											}
										} else if (
											transition === "noop" &&
											evaluation.status === "healthy" &&
											openIncidentId !== null
										) {
											const incidentId = openIncidentId
											const runtime = txIncidentById.get(incidentId)
											if (
												runtime !== undefined &&
												evaluation.fingerprintHash !== null
											) {
												const existing = Arr.findFirst(
													runtime.entries,
													(entry) =>
														entry.fingerprintHash === evaluation.fingerprintHash,
												)
												if (Option.isSome(existing)) {
													runtime.entries = upsertFingerprintEntry(
														runtime.entries,
														{
															...existing.value,
															lastValue: evaluation.value,
														},
													)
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
											if (
												runtime !== undefined &&
												evaluation.fingerprintHash !== null
											) {
												const existing = Arr.findFirst(
													runtime.entries,
													(entry) =>
														entry.fingerprintHash === evaluation.fingerprintHash,
												)
												if (Option.isSome(existing)) {
													runtime.entries = upsertFingerprintEntry(
														runtime.entries,
														{
															...existing.value,
															lastValue: evaluation.value,
														},
													)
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
													.select(
														"detectorKey",
														"fingerprintHash",
														"lastSampleCount",
													)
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
														...(runtime !== undefined &&
														runtime.entries.length > 0
															? { fingerprintsJson: runtime.entries }
															: undefined),
													},
													runtime === undefined
														? {}
														: {
																reopenCount: runtime.row.reopenCount,
																triggeredBefore: Num.increment(
																	runtime.row.lastTriggeredAt,
																),
															},
												)
												if (resolved) {
													txStats.incidentsResolved = Num.increment(
														txStats.incidentsResolved,
													)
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

		stats.incidentsOpened = Num.sum(stats.incidentsOpened, persisted.txStats.incidentsOpened)
		stats.incidentsAttached = Num.sum(stats.incidentsAttached, persisted.txStats.incidentsAttached)
		stats.incidentsReopened = Num.sum(stats.incidentsReopened, persisted.txStats.incidentsReopened)
		stats.incidentsContinued = Num.sum(stats.incidentsContinued, persisted.txStats.incidentsContinued)
		stats.incidentsResolved = Num.sum(stats.incidentsResolved, persisted.txStats.incidentsResolved)

		// AI auto-triage (org opt-in) runs only after the incident + detector-state
		// transaction has committed.
		yield* Effect.forEach(
			persisted.pendingTriages,
			Effect.fnUntraced(function* ({ incidentId, errorIssueId, evaluation }) {
				yield* Effect.gen(function* () {
					const triage = yield* maybeEnqueueTriage({
						orgId,
						incidentKind: "anomaly",
						incidentId,
						...(errorIssueId == null ? undefined : { issueId: errorIssueId }),
						context: {
							signalType: evaluation.signalType,
							serviceName: evaluation.serviceName,
							deploymentEnv: evaluation.deploymentEnv,
							fingerprintHash: evaluation.fingerprintHash,
							// Same two-scale mismatch as the alert path: unmapped, a `warning`
							// anomaly reached the snapshot as an unclassified incident.
							severity: issueSeverityFromAlert(evaluation.severity),
							observedValue: evaluation.value,
							thresholdValue: evaluation.threshold,
							startedAtMs: nowMs,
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
										$.id.eq(incidentId),
										$.triageStatus.eq("none"),
									]),
							),
						)
					}
				}).pipe(
					// Isolate per-incident triage failures so one incident cannot block
					// triage enqueueing for remaining incidents in the same tick.
					Effect.catchCauseIf(
						(cause) => !Cause.hasInterruptsOnly(cause),
						(cause) =>
							Effect.logWarning("Anomaly triage enqueue failed").pipe(
								Effect.annotateLogs({
									orgId,
									incidentId,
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
		const staleCutoff = Num.subtract(nowMs, NO_DATA_RESOLVE_MS)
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
		stats.incidentsResolved = Num.sum(stats.incidentsResolved, resolvedStaleCount)

		if (runRetention) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AnomalyDetectorStates).where(($) => [
						$.orgId.eq(orgId),
						// Keep detector state for any incident still waiting in the bounded
						// no-data sweep until the sweep resolves it and clears openIncidentId.
						$.openIncidentId.isNull(),
						$.lastEvaluatedAt.lt(Num.subtract(nowMs, STATE_RETENTION_MS)),
					]),
				),
			)
		}

		return stats
	})

	const runTick: AnomalyDetectionServiceApi["runTick"] = Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const runRetention =
			Num.remainder(
				Math.floor(Num.divideUnsafe(nowMs, TICK_CADENCE_MS)),
				RETENTION_PHASE_EVERY_N_TICKS,
			) === 0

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
					failed: Ref.update(orgFailures, (n) => Num.increment(n)).pipe(Effect.as(emptyStats)),
					failureMessage: "Anomaly tick failed for org",
					skipMessage: "Skipping org with quarantined warehouse",
					gateLookup: withOutboundPermit,
				}),
			{ concurrency: 4 },
		)

		const totals = Arr.reduce(results, emptyStats, (acc, r) => ({
			seriesEvaluated: Num.sum(acc.seriesEvaluated, r.seriesEvaluated),
			incidentsOpened: Num.sum(acc.incidentsOpened, r.incidentsOpened),
			incidentsAttached: Num.sum(acc.incidentsAttached, r.incidentsAttached),
			incidentsReopened: Num.sum(acc.incidentsReopened, r.incidentsReopened),
			incidentsContinued: Num.sum(acc.incidentsContinued, r.incidentsContinued),
			incidentsResolved: Num.sum(acc.incidentsResolved, r.incidentsResolved),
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

		...incidents,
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
