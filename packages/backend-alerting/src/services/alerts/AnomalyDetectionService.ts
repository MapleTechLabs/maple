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
import {
	AlertRules,
	AnomalyDetectorSettings,
	AnomalyDetectorStates,
	AnomalyIncidents,
	OrgClickHouseSettings,
	OrgIngestKeys,
} from "@maple/db/tables"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { EdgeCacheService } from "@maple/cache"
import { runWarehouseOrgTurn } from "@maple/backend-core/warehouse/warehouse-org-quarantine"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	Context,
	Effect,
	HashSet,
	Layer,
	Option,
	Ref,
	Semaphore,
	Schema,
} from "effect"
import { isTriageSkipReason, maybeEnqueueTriage } from "@maple/backend-errors/ai-triage-enqueue"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { listActiveSmartAlertOrgs } from "./smart-alerts-incidents"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { issueSeverityFromAlert } from "@maple/backend-errors/severity-map"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { makePersistenceError, HOUR_MS, TICK_CADENCE_MS } from "./anomaly/incident-model"
import {
	anomalyScopeCovers,
	isDefaultAnomalyScope,
	storedAnomalyScope,
	type AnomalyRuleScope,
} from "./anomaly/anomaly-rule"
import { makeAnomalySettings } from "./anomaly/settings"
import { makeDetectorInputs } from "./anomaly/detector-inputs"
import { makeIncidentOperations } from "./anomaly/incident-operations"
import { persistDecisions } from "./anomaly/persist-decisions"

export { makePersistenceError } from "./anomaly/incident-model"

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgIdSchema)
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-anomaly")

/** Org-level claim lock TTL — slightly under the 5-minute tick cadence. */
const ORG_LOCK_TTL_MS = Num.multiply(Num.multiply(4, 60), 1000)
const NO_DATA_RESOLVE_MS = Num.multiply(Num.multiply(60, 60), 1000)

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
	Database | WarehouseQueryService | OrgClickHouseRuntimeConfig | EdgeCacheService | InvestigationStarter
> = Effect.gen(function* () {
	const database = yield* Database
	const warehouse = yield* WarehouseQueryService
	const orgChSettings = yield* OrgClickHouseRuntimeConfig
	const edgeCache = yield* EdgeCacheService
	// Starts the investigation agent when an incident opens (org opt-in).
	const starter = yield* InvestigationStarter

	const dbExecute = makeDbExecute(database, "AnomalyDetectionService", makePersistenceError)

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
		isSmartAlertHandover: boolean,
		/** The org's own enabled anomaly rules: all a handed-over org is still evaluated for. */
		customScopes: ReadonlyArray<AnomalyRuleScope>,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.anomaly.run_retention": runRetention,
			"maple.anomaly.smart_alert_handover": isSmartAlertHandover,
			"maple.anomaly.custom_rule_count": customScopes.length,
		})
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

		if (!isSmartAlertHandover || customScopes.length > 0) {
			const prepared = yield* prepareDetectorInputs(
				systemTenant(orgId, SYSTEM_USER_ID),
				nowMs,
				settings,
			)
			const inputs = isSmartAlertHandover
				? {
						...prepared,
						orderedDecisions: Arr.filter(prepared.orderedDecisions, ({ evaluation }) =>
							Arr.some(customScopes, (scope) => anomalyScopeCovers(scope, evaluation)),
						),
					}
				: prepared
			stats.seriesEvaluated = inputs.orderedDecisions.length
			const persisted = yield* persistDecisions(dbExecute, orgId, nowMs, inputs)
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
		}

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
		// Orgs with live Maple AI Alerts (past warmup, recently scored, and routed to an enabled destination)
		// replace legacy detection, except inside the scope of the org's own anomaly rules. Other orgs keep
		// all of it, while `mustProcess` keeps open legacy anomalies in scope so they resolve cleanly.
		const smartAlertOrgs = yield* dbExecute((db) => listActiveSmartAlertOrgs(db, nowMs))
		const smartAlertOrgIds = [...smartAlertOrgs]
		// Handed-over orgs without open legacy incidents skip `processOrg`; still prune their stale
		// legacy detector state during the retention pass so rows do not accumulate indefinitely.
		if (runRetention && Arr.isReadonlyArrayNonEmpty(smartAlertOrgIds)) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AnomalyDetectorStates).where(($) => [
						$.orgId.in_(...smartAlertOrgIds),
						$.openIncidentId.isNull(),
						$.lastEvaluatedAt.lt(Num.subtract(nowMs, STATE_RETENTION_MS)),
					]),
				),
			).pipe(
				Effect.ignore({
					log: "Warn",
					message: "Failed to prune legacy detector states for Maple AI Alerts orgs",
				}),
			)
		}
		const smartAlertRules = Arr.isReadonlyArrayNonEmpty(smartAlertOrgIds)
			? yield* dbExecute((db) =>
					db.run(
						PG.from(AlertRules)
							.select("orgId", "serviceNamesJson", "environmentsJson", "anomalySignalsJson")
							.where(($) => [
								$.orgId.in_(...smartAlertOrgIds),
								$.signalType.eq("anomaly"),
								$.enabled.eq(true),
							]),
					),
				)
			: []
		const customScopesByOrg = Arr.groupBy(
			Arr.filter(
				Arr.map(smartAlertRules, (rule) => ({ orgId: rule.orgId, ...storedAnomalyScope(rule) })),
				(scope) => !isDefaultAnomalyScope(scope),
			),
			(scope) => scope.orgId,
		)
		const customScopesOf = (org: OrgId): ReadonlyArray<AnomalyRuleScope> => customScopesByOrg[org] ?? []
		const isDetected = (org: OrgId) => !HashSet.has(smartAlertOrgs, org) || customScopesOf(org).length > 0
		const candidates = new Set<OrgId>([...Arr.filter([...knownOrgs], isDetected), ...mustProcess])

		const activeOrgs = yield* resolveActiveOrgs(Arr.filter([...candidates], isDetected), nowMs)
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
				runWarehouseOrgTurn(
					edgeCache,
					org,
					nowMs,
					processOrg(
						org,
						nowMs,
						runRetention,
						HashSet.has(smartAlertOrgs, org),
						customScopesOf(org),
					),
					{
						skipped: emptyStats,
						failed: Ref.update(orgFailures, (n) => Num.increment(n)).pipe(Effect.as(emptyStats)),
						failureMessage: "Anomaly tick failed for org",
						skipMessage: "Skipping org with quarantined warehouse",
						gateLookup: withOutboundPermit,
					},
				),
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
				OrgClickHouseRuntimeConfig.layer,
				InvestigationStarter.layer,
			),
		),
	)
}
