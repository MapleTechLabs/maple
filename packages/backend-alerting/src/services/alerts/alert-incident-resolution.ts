import {
	type AlertIncidentId,
	AlertIncidentNotFoundError,
	AlertIncidentResolvedError,
	AlertPersistenceError,
	type AlertRuleId,
	type OrgId,
	UNGROUPED_GROUP_KEY,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertIncidentEvents,
	AlertIncidents,
	type AlertIncidentRow,
	AlertRules,
	AlertRuleStates,
} from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Effect,
	Exit,
	HashMap,
	HashSet,
	Metric,
	Option,
	Ref,
	Result,
	Schema,
} from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { resolveForAlertIncident } from "@maple/backend-alerting/status-pages/auto-incidents"
import { makeResolveRouting, retireAlertGroups, type RetiredIncidents } from "./alert-stale-groups"
import { IncidentResolvedDeferred } from "./alert-flow-workflow"
import { nextIncidentEventTime } from "./alert-incident-event-time"
import { completeFlowDeferred } from "./pg-workflow-engine"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { IncidentPushBudget } from "./alert-push-budget"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import { rowToIncidentDocument } from "./AlertReadModelsService"
import type { NormalizedRule } from "./AlertRuleModel"
import type { makeAlertRulePersistence } from "./AlertRulesService"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import {
	manualResolveNote,
	SILENT_GROUP_RESOLVE_DETAIL,
} from "@maple/backend-notifications/delivery/resolution-notes"
import type { LivenessVerdict } from "./telemetry-liveness"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import {
	afterHold,
	clearedAcknowledgement,
	decodeAlertIncidentEventIdSync,
	isolate,
	makeSyntheticResolveEvaluation,
	ruleForResolve,
	type EvaluatedRule,
	type LivenessGateDecision,
	type RuleClaim,
} from "./alert-service-shared"

/** Orphans whose all-clears (one chart read each) are built, then announced, at once. */
const ORPHAN_PREPARE_CONCURRENCY = 8

/** An uptime group leaves with its monitor, never because telemetry stopped. */
const UPTIME_LIVENESS: LivenessVerdict = {
	dataFlowing: true,
	reason: "ok",
	observedCount: 0,
	baselineCount: 0,
	ratio: null,
	samplingDelta: null,
}

export type AlertRulePersistenceApi = ReturnType<typeof makeAlertRulePersistence>

/**
 * Manual, flow-driven, config-change (stale), and orphaned-group incident resolution with
 * all-clear notification queueing, telemetry-liveness gating, and status-page synchronization.
 */
export const makeAlertIncidentResolution = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly rulePersistence: AlertRulePersistenceApi
	readonly ruleClaims: AlertRuleClaimsApi
	readonly notifications: AlertIncidentNotifications
}) => {
	const { database, runtime, rulePersistence, ruleClaims, notifications } = options
	const { requireRuleRow, normalizeRuleRow } = rulePersistence
	const {
		writeUnderClaim,
		livenessServicesForIncident,
		livenessWindowMinutes,
		telemetryStillFlowing,
		decideLivenessGate,
		recordHold,
	} = ruleClaims
	const { syncStatusPages, pushQueuedNotification } = notifications
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	// The outbox is durable. Phone and status-page updates follow commit.
	const announceResolved = (
		orgId: OrgId,
		normalized: NormalizedRule,
		outcome: RetiredIncidents[number],
		timestamp: number,
		pushBudget: IncidentPushBudget | null,
		/** The signal came back, though a flow's note says so in its own words. */
		recovered = outcome.evaluation.resolutionNote === undefined,
	) => {
		const ruleId = normalized.id
		return Effect.gen(function* () {
			if (outcome.incident.holdReason !== null) {
				yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
			}
			if (outcome.flapPaged !== undefined && outcome.flapPaged.size === 0) {
				yield* Effect.logInfo("Skipping resolve notification for flapping incident").pipe(
					Effect.annotateLogs({
						ruleId,
						incidentId: outcome.incident.id,
						groupKey: outcome.incident.groupKey ?? UNGROUPED_GROUP_KEY,
					}),
				)
			} else {
				yield* pushQueuedNotification(
					orgId,
					outcome.resolveRule,
					outcome.resolvedIncident,
					outcome.evaluation,
					"resolve",
					timestamp,
					pushBudget,
					outcome.silenceId,
					outcome.owed,
					afterHold(outcome.incident, outcome.heldForMs),
				)
			}
			yield* syncStatusPages(
				normalized.signalType,
				{ orgId, alertIncidentId: outcome.incident.id },
				(db) =>
					resolveForAlertIncident(db, {
						orgId,
						alertIncidentId: outcome.incident.id,
						at: timestamp,
						recovered,
					}),
			)
		}).pipe(
			isolate("Failed to announce a resolved incident", {
				orgId,
				ruleId,
				incidentId: outcome.incident.id,
			}),
		)
	}
	/**
	 * Resolves an open incident and sends its all-clear. A person's resolve (`actor`) is recorded
	 * and keeps the group quiet until it has been well; an alert flow's resolve is neither.
	 */
	const closeIncident = Effect.fn("AlertsService.closeIncident")(function* (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		opts: {
			readonly actor: AlertIncidentActor | null
			readonly note: string
			readonly recovered?: boolean
		},
	) {
		const actor = opts.actor
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.alert.incident_id": incidentId,
			"maple.alert.resolve_source": actor?.source ?? "alert_flow",
		})
		const found = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
					.limit(1),
			),
		)
		const incident = found[0]
		if (incident === undefined) {
			return yield* new AlertIncidentNotFoundError({
				message: `No such alert incident: '${incidentId}'`,
				incidentId,
			})
		}
		const alreadyResolved = new AlertIncidentResolvedError({
			message: "The incident is already resolved",
			incidentId,
		})
		if (incident.status !== "open") return yield* alreadyResolved
		const timestamp = yield* now
		const resolvedAt = Num.ReducerMax.combine(timestamp, incident.firstTriggeredAt)
		const note = opts.note
		// The all-clear is prepared before anything changes and written with the resolve, so an
		// incident is never left resolved here and still firing in a pager.
		const routing = makeResolveRouting(notifications, orgId, timestamp)
		const allClear = yield* Effect.gen(function* () {
			const ruleRow = yield* requireRuleRow(orgId, incident.ruleId)
			const normalized = yield* normalizeRuleRow(ruleRow)
			const evaluation: EvaluatedRule = {
				...makeSyntheticResolveEvaluation(normalized, note),
				resolutionNote: note,
			}
			// Prepared even for an incident that told nobody: a page may land before the resolve
			// commits, and the transaction decides from what it then holds. A flow's incident
			// owes its all-clear only to the destinations its run told.
			const atSeverity = ruleForResolve(normalized, incident)
			const resolveRule =
				incident.flowId === null
					? atSeverity
					: { ...atSeverity, name: incident.ruleName, destinationIds: [] }
			const item = {
				incident,
				resolveRule,
				evaluation,
				heldForMs:
					incident.heldSince === null ? 0 : Num.max(0, Num.subtract(timestamp, incident.heldSince)),
				resolvedIncident: {
					...incident,
					status: "resolved",
					resolvedAt,
					holdReason: null,
					heldSince: null,
					...clearedAcknowledgement,
					updatedAt: timestamp,
				} satisfies AlertIncidentRow,
			}
			const before = yield* dbExecute((db) => routing.readRouting(db, [item]))
			const prepared = yield* routing.prepare(item, before)
			return { normalized, prepared }
		}).pipe(
			Effect.mapError((error) =>
				Schema.is(AlertPersistenceError)(error)
					? error
					: new AlertPersistenceError({
							message: "The all-clear could not be prepared, so the incident was left open",
							cause: error.message,
						}),
			),
		)
		const resolved = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const rows = yield* db.run(
						PG.update(AlertIncidents)
							.set({
								status: "resolved",
								resolvedAt,
								holdReason: null,
								heldSince: null,
								silencedAt: null,
								// The rule may still breach: nothing reopens until it has been well once.
								quietSince: actor === null ? null : timestamp,
								...clearedAcknowledgement,
								updatedAt: timestamp,
							})
							.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId), $.status.eq("open")])
							.returning(),
					)
					if (!Arr.isReadonlyArrayNonEmpty(rows)) return yield* alreadyResolved
					// The UPDATE holds the incident lock. An ack could have committed
					// while we prepared the all-clear.
					const eventTime = yield* nextIncidentEventTime(
						db,
						orgId,
						incidentId,
						timestamp,
						incident.firstTriggeredAt,
					)
					// A person's resolve names them; the engine's (a handover, a flow's end) keeps its
					// reason on the timeline, since the all-clear carrying it may not be delivered.
					yield* db.run(
						PG.insertInto(AlertIncidentEvents).values({
							id: decodeAlertIncidentEventIdSync(makeUuid()),
							orgId,
							incidentId,
							type: "resolved",
							actorUserId: actor === null ? null : actor.userId,
							actorName: actor === null ? null : actor.name,
							source: actor === null ? null : actor.source,
							detail: actor === null ? note : null,
							createdAt: eventTime,
						}),
					)
					const [outcome] = yield* routing.queue(db, [allClear.prepared])
					if (incident.flowRunId !== null) {
						yield* completeFlowDeferred(db, {
							orgId,
							runId: incident.flowRunId,
							deferred: IncidentResolvedDeferred,
							exit: Exit.succeed({ resolvedAtMs: resolvedAt }),
							nowMs: timestamp,
						})
					}
					return { row: rows[0], outcome }
				}),
			),
		)
		if (incident.flowRunId !== null) {
			const alertingCluster = yield* Effect.serviceOption(AlertingClusterWake)
			if (Option.isSome(alertingCluster)) {
				yield* alertingCluster.value
					.trigger({
						_tag: "AlertFlowRun",
						orgId,
						runId: incident.flowRunId,
						immediate: true,
					})
					.pipe(
						Effect.ignore({
							log: "Warn",
							message: "Failed to wake AlertFlowRunEntity after incident resolution",
						}),
					)
			}
		}
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
		yield* announceResolved(
			orgId,
			allClear.normalized,
			resolved.outcome,
			resolvedAt,
			null,
			opts.recovered ?? false,
		)
		return rowToIncidentDocument(resolved.row)
	})

	const resolveIncident = (orgId: OrgId, incidentId: AlertIncidentId, actor: AlertIncidentActor) =>
		closeIncident(orgId, incidentId, { actor, note: manualResolveNote(actor.name) })

	const announceRetiredIncidents = Effect.fn("AlertsService.announceRetiredIncidents")(function* (
		orgId: OrgId,
		normalized: NormalizedRule,
		retired: RetiredIncidents,
		timestamp: number,
		pushBudget: IncidentPushBudget | null,
	) {
		if (retired.length === 0) return
		yield* Effect.forEach(
			retired,
			(outcome) => announceResolved(orgId, normalized, outcome, timestamp, pushBudget),
			{ concurrency: ORPHAN_PREPARE_CONCURRENCY, discard: true },
		)
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, retired.length)
		yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, retired.length)
	})

	const resolveDisabledRule = Effect.fn("AlertsService.resolveDisabledRule")(function* (
		orgId: OrgId,
		normalized: NormalizedRule,
		pushBudget: IncidentPushBudget,
	) {
		const result = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					// A sweep can outlive the disabled rule it read. Recheck under the edit lock.
					const [disabled] = yield* db.run(
						PG.from(AlertRules)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(normalized.id), $.enabled.eq(false)])
							.forUpdate(),
					)
					if (!disabled) return null
					return yield* retireAlertGroups(db, orgId, normalized, "all", now, notifications)
				}),
			),
		)
		if (result)
			yield* announceRetiredIncidents(orgId, normalized, result.retired, result.timestamp, pushBudget)
	})

	const resolveOrphans = Effect.fn("AlertsService.resolveOrphanedGroupIncidents")(function* (
		orgId: OrgId,
		ruleId: AlertRuleId,
		normalized: NormalizedRule,
		orphaned: ReadonlyArray<AlertIncidentRow>,
		timestamp: number,
		pushBudget: IncidentPushBudget,
		claim: RuleClaim,
		expiredGroups: HashSet.HashSet<string>,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.alert.rule_id": ruleId,
			"maple.alert.orphaned_count": orphaned.length,
		})

		// A group leaves the results because the thing it described went away, or because the
		// service stopped reporting; resolving on the second pages an all-clear mid-outage. One
		// probe per distinct (service scope, onset), and each orphan keeps its own hold clock.
		const probes = yield* Ref.make(HashMap.empty<string, LivenessVerdict>())
		const livenessFor = (services: ReadonlyArray<string>, openedAtMs: number) =>
			Effect.gen(function* () {
				const key = `${openedAtMs}\u0000${Arr.join(services, "\u0000")}`
				const known = yield* Ref.get(probes)
				const cached = HashMap.get(known, key)
				if (cached._tag === "Some") return cached.value
				const verdict = yield* telemetryStillFlowing(
					orgId,
					normalized,
					openedAtMs,
					timestamp,
					services,
				)
				yield* Ref.update(probes, HashMap.set(key, verdict))
				return verdict
			})

		const decisions = yield* Effect.forEach(orphaned, (incident) =>
			Effect.gen(function* () {
				if (HashSet.has(expiredGroups, incident.groupKey ?? UNGROUPED_GROUP_KEY)) {
					const gate: Extract<LivenessGateDecision, { kind: "resolve" }> = {
						kind: "resolve",
						reason: SILENT_GROUP_RESOLVE_DETAIL,
						heldForMs: 0,
					}
					// The all-clear must not read "back within its threshold": nothing came back.
					return Result.succeed({ incident, gate, note: SILENT_GROUP_RESOLVE_DETAIL })
				}
				// An uptime group leaves when its monitor is relinked or deleted, never
				// because telemetry stopped, so there is nothing to probe.
				const liveness: LivenessVerdict =
					normalized.signalType === "uptime"
						? UPTIME_LIVENESS
						: yield* livenessFor(
								livenessServicesForIncident(normalized, incident.groupKey),
								incident.firstTriggeredAt,
							)
				const gate = decideLivenessGate(
					incident,
					liveness,
					livenessWindowMinutes(normalized),
					timestamp,
				)
				if (gate.kind === "hold") {
					yield* recordHold(incident, gate, liveness, timestamp, claim)
					return Result.failVoid
				}
				return Result.succeed({ incident, gate, note: null })
			}),
		)
		const candidates = Arr.getSuccesses(decisions)
		if (!Arr.isReadonlyArrayNonEmpty(candidates)) return

		// Where an all-clear goes is read twice on the same rules: before preparing, to build a
		// payload (and its chart, a warehouse read per group) only where someone may hear it, and
		// inside the fenced resolve, which decides. A page that lands after that read gets its
		// all-clear from the delivery worker, whose late-page check waits on the resolve's lock.
		const items = Arr.map(candidates, ({ incident, gate, note }) => ({
			incident,
			heldForMs: gate.heldForMs,
			resolveRule: ruleForResolve(normalized, incident),
			evaluation: {
				...makeSyntheticResolveEvaluation(
					normalized,
					gate.reason ?? "Auto-resolved: group no longer appears in evaluation results",
				),
				...(note === null ? undefined : { resolutionNote: note }),
			} satisfies EvaluatedRule,
			resolvedIncident: {
				...incident,
				status: "resolved",
				resolvedAt: Num.max(timestamp, incident.firstTriggeredAt),
				holdReason: null,
				heldSince: null,
				...clearedAcknowledgement,
				updatedAt: timestamp,
			} satisfies AlertIncidentRow,
		}))
		const routing = makeResolveRouting(notifications, orgId, timestamp)
		const before = yield* dbExecute((db) => routing.readRouting(db, items))
		const prepared = yield* Effect.forEach(items, (item) => routing.prepare(item, before), {
			concurrency: ORPHAN_PREPARE_CONCURRENCY,
		})

		// One fenced transaction resolves the batch, queues its all-clears and drops its state
		// rows, so a lost claim writes none of it. RETURNING skips an incident resolved since the
		// snapshot. An all-clear owed since the first read gets a payload here, without a chart:
		// no warehouse read runs while the claim and incident rows are locked.
		const written = yield* writeUnderClaim(claim, (db) =>
			Effect.gen(function* () {
				const resolvedRows = yield* db.run(
					PG.update(AlertIncidents)
						.set(($) => ({
							status: "resolved",
							resolvedAt: PG.greatest(
								$.firstTriggeredAt,
								PG.typedValue(AlertIncidents.columns.firstTriggeredAt, timestamp),
							),
							holdReason: null,
							heldSince: null,
							silencedAt: null,
							...clearedAcknowledgement,
							updatedAt: timestamp,
						}))
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.in_(...Arr.map(prepared, (p) => p.incident.id)),
							$.status.eq("open"),
						])
						.returning("id"),
				)
				const resolvedIds = new Set(Arr.map(resolvedRows, (row) => row.id))
				const resolved = Arr.filter(prepared, (p) => resolvedIds.has(p.incident.id))
				if (!Arr.isArrayNonEmpty(resolved)) return []
				const outcomes = yield* routing.queue(db, resolved)
				yield* db.run(
					PG.deleteFrom(AlertRuleStates).where(($) => [
						$.orgId.eq(orgId),
						$.ruleId.eq(ruleId),
						$.groupKey.in_(
							...Arr.map(resolved, (p) => p.incident.groupKey ?? UNGROUPED_GROUP_KEY),
						),
					]),
				)
				return outcomes
			}),
		)

		yield* announceRetiredIncidents(orgId, normalized, written, timestamp, pushBudget)

		yield* Effect.annotateCurrentSpan({ "maple.alert.orphans_resolved": written.length })
	})

	// Untraced: most evaluations orphan nothing, and only the resolve is worth a span.
	const resolveOrphanedGroupIncidents = Effect.fnUntraced(function* (
		orgId: OrgId,
		ruleId: AlertRuleId,
		normalized: NormalizedRule,
		evaluatedGroups: HashSet.HashSet<string>,
		timestamp: number,
		openIncidents: ReadonlyArray<AlertIncidentRow>,
		pushBudget: IncidentPushBudget,
		claim: RuleClaim,
		// Groups a rule that alerts on no data stopped expecting: resolved with no telemetry check.
		expiredGroups: HashSet.HashSet<string> = HashSet.empty(),
	) {
		// Supplied from the tick-head prefetch instead of re-read here. Only incidents whose
		// group was NOT evaluated survive the filter, and this tick wrote nothing for those, so
		// the snapshot agrees with a fresh read except for an out-of-band resolve since the tick
		// began, which the `status = 'open'` guard on the resolve below turns into a no-op.
		const orphaned = Arr.filter(
			openIncidents,
			(i) => !HashSet.has(evaluatedGroups, i.groupKey ?? UNGROUPED_GROUP_KEY),
		)
		if (orphaned.length === 0) return
		yield* resolveOrphans(
			orgId,
			ruleId,
			normalized,
			orphaned,
			timestamp,
			pushBudget,
			claim,
			expiredGroups,
		)
	})
	return {
		announceResolved,
		closeIncident,
		resolveIncident,
		resolveDisabledRule,
		announceRetiredIncidents,
		resolveOrphanedGroupIncidents,
	} as const
}

export type AlertIncidentResolution = ReturnType<typeof makeAlertIncidentResolution>
