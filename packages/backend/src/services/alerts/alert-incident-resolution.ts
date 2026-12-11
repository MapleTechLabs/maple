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
import { AlertIncidentEvents, AlertIncidents, type AlertIncidentRow, AlertRuleStates } from "@maple/db/tables"
import { Array as Arr, Effect, Exit, HashSet, Metric, Schema } from "effect"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { resolveForAlertIncident } from "@maple/backend/services/status-pages/auto-incidents"
import { closeSignalEpisodes } from "./alert-flow-routing"
import { IncidentResolvedDeferred } from "./alert-flow-workflow"
import { completeFlowDeferred } from "./pg-workflow-engine"
import { makePersistenceError } from "./alert-persistence"
import type { IncidentPushBudget } from "./alert-push-budget"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import { rowToIncidentDocument } from "./AlertReadModelsService"
import type { NormalizedRule } from "./AlertRuleModel"
import type { makeAlertRulePersistence } from "./AlertRulesService"
import type { AlertRuntimeApi } from "./AlertRuntime"
import { manualResolveNote } from "./delivery/resolution-notes"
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
	toldNobody,
	type EvaluatedRule,
	type PreparedIncidentDelivery,
} from "./alert-service-shared"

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
		livenessServicesForIncident,
		livenessWindowMinutes,
		telemetryStillFlowing,
		decideLivenessGate,
		recordHold,
	} = ruleClaims
	const {
		syncStatusPages,
		pagedDestinationsQuery,
		toDestinationSet,
		incidentPagedDestinations,
		prepareIncidentDeliveries,
		findActiveSilence,
		insertIncidentDeliveries,
		queueIncidentNotifications,
	} = notifications
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	/**
	 * What follows an incident resolved outside a check, once its row says so: its status
	 * page, its hold metric and the all-clear. A flap-suppressed incident announces nothing.
	 */
	const announceResolved = Effect.fn("AlertsService.announceResolved")(function* (
		orgId: OrgId,
		normalized: NormalizedRule,
		incident: AlertIncidentRow,
		evaluation: EvaluatedRule,
		timestamp: number,
		pushBudget: IncidentPushBudget | null,
		/** The all-clear rows, when the caller already wrote them with the resolve. */
		queued?: ReadonlyArray<PreparedIncidentDelivery>,
	) {
		if (incident.holdReason !== null) {
			yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
		}
		const flapPaged = toldNobody(incident)
			? yield* incidentPagedDestinations(orgId, incident.id)
			: undefined
		if (flapPaged !== undefined && flapPaged.size === 0) {
			yield* Effect.logInfo("Skipping resolve notification for flapping incident").pipe(
				Effect.annotateLogs({ ruleId: normalized.id, incidentId: incident.id }),
			)
		} else {
			// A held incident still tells the phone it was waiting on data, not that a value recovered.
			const heldForMs = incident.heldSince === null ? 0 : timestamp - incident.heldSince
			const resolveRule = ruleForResolve(normalized, incident)
			const silence = yield* findActiveSilence(
				orgId,
				resolveRule,
				incident.groupKey,
				incident.labelsJson,
				timestamp,
			)
			yield* queueIncidentNotifications(
				orgId,
				resolveRule,
				{
					...incident,
					status: "resolved",
					resolvedAt: timestamp,
					holdReason: null,
					heldSince: null,
					...clearedAcknowledgement,
					updatedAt: timestamp,
				},
				evaluation,
				"resolve",
				timestamp,
				pushBudget,
				silence,
				afterHold(incident, heldForMs),
				// Already written: nothing more to insert, the phone still hears it.
				queued === undefined ? undefined : [],
				flapPaged,
			)
		}
		yield* syncStatusPages(normalized.signalType, { orgId, alertIncidentId: incident.id }, (db) =>
			resolveForAlertIncident(db, { orgId, alertIncidentId: incident.id, at: timestamp }),
		)
	})

	/**
	 * Resolves an open incident and sends its all-clear. A person's resolve (`actor`) is recorded
	 * and keeps the group quiet until it has been well; an alert flow's resolve is neither.
	 */
	const closeIncident = Effect.fn("AlertsService.closeIncident")(function* (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		opts: { readonly actor: AlertIncidentActor | null; readonly note: string },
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
		const note = opts.note
		// The all-clear is prepared before anything changes and written with the resolve, so an
		// incident is never left resolved here and still firing in a pager.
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
			const silence = yield* findActiveSilence(
				orgId,
				resolveRule,
				incident.groupKey,
				incident.labelsJson,
				timestamp,
			)
			const deliveries = yield* prepareIncidentDeliveries(
				orgId,
				resolveRule,
				{
					...incident,
					status: "resolved",
					resolvedAt: timestamp,
					holdReason: null,
					heldSince: null,
					...clearedAcknowledgement,
					updatedAt: timestamp,
				},
				evaluation,
				"resolve",
				timestamp,
				silence?.id ?? (incident.silencedAt !== null ? incident.silenceId : null),
			)
			return { normalized, evaluation, deliveries }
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
								resolvedAt: timestamp,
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
					if (rows.length > 0) {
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
								createdAt: timestamp,
							}),
						)
						// Read under the resolve's lock: an incident that told nobody still owes the
						// all-clear to each destination a page reached before it committed.
						const owed = !toldNobody(rows[0] ?? incident)
							? allClear.deliveries
							: yield* db.run(pagedDestinationsQuery(orgId, incidentId)).pipe(
									Effect.map(toDestinationSet),
									Effect.map((paged) =>
										Arr.filter(allClear.deliveries, (delivery) =>
											paged.has(delivery.destinationId),
										),
									),
								)
						if (owed.length > 0) yield* insertIncidentDeliveries(db, owed)
						if (incident.flowRunId !== null) {
							yield* completeFlowDeferred(db, {
								orgId,
								runId: incident.flowRunId,
								deferred: IncidentResolvedDeferred,
								exit: Exit.succeed({ resolvedAtMs: timestamp }),
								nowMs: timestamp,
							})
						}
					}
					return rows
				}),
			),
		)
		const resolvedRow = resolved[0]
		if (resolvedRow === undefined) return yield* alreadyResolved
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
		// What is left tells status pages and phones: best effort, logged when it fails.
		yield* announceResolved(
			orgId,
			allClear.normalized,
			incident,
			allClear.evaluation,
			timestamp,
			null,
			allClear.deliveries,
		).pipe(isolate("A hand-resolved incident could not be announced", { incidentId }))
		return rowToIncidentDocument(resolvedRow)
	})

	const resolveIncident = (orgId: OrgId, incidentId: AlertIncidentId, actor: AlertIncidentActor) =>
		closeIncident(orgId, incidentId, { actor, note: manualResolveNote(actor.name) })

	const resolveStaleIncidents = Effect.fn("AlertsService.resolveStaleIncidents")(function* (
		orgId: OrgId,
		ruleId: AlertRuleId,
		normalized: NormalizedRule,
		opts: {
			readonly staleGroupKeys?: HashSet.HashSet<string>
			readonly resolveAll?: boolean
			/** Absent on the rule-edit paths, which are one user action. */
			readonly pushBudget?: IncidentPushBudget
		},
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": ruleId })
		const openIncidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						$.ruleId.eq(ruleId),
						$.status.eq("open"),
						$.flowId.isNull(),
					]),
			),
		)

		const toResolve = opts.resolveAll
			? openIncidents
			: Arr.filter(
					openIncidents,
					(i) =>
						i.groupKey != null &&
						(opts.staleGroupKeys ? HashSet.has(opts.staleGroupKeys, i.groupKey) : false),
				)

		// Routed groups have no incident of their own: end their episodes so flows resolve theirs.
		const staleKeys = opts.resolveAll
			? ("all" as const)
			: opts.staleGroupKeys === undefined
				? []
				: Arr.fromIterable(opts.staleGroupKeys)
		const closedAt = yield* now
		yield* dbExecute((db) => closeSignalEpisodes(db, orgId, ruleId, staleKeys, closedAt))

		if (toResolve.length === 0) {
			// A fresh start forgets the rule's groups even when none had an incident: a rule
			// that alerts on absent groups would otherwise still expect the old ones.
			if (opts.resolveAll) {
				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(AlertRuleStates).where(($) => [$.orgId.eq(orgId), $.ruleId.eq(ruleId)]),
					),
				)
			}
			return
		}

		const timestamp = yield* now
		const syntheticEvaluation = makeSyntheticResolveEvaluation(
			normalized,
			"Auto-resolved: rule configuration changed",
		)
		const staleGroupKeys = Arr.map(toResolve, (i) => i.groupKey ?? UNGROUPED_GROUP_KEY)

		// Same guards as resolveOrphanedGroupIncidents: `status = 'open'` plus
		// RETURNING skips an incident resolved since the select (no second
		// all-clear), and a flap-suppressed incident gets no resolve notification.
		const resolveOutcomes = yield* Effect.forEach(toResolve, (incident) =>
			Effect.gen(function* () {
				// A hold is a sub-state of open; a config-driven resolve ends it too.
				const resolved = yield* dbExecute((db) =>
					db.run(
						PG.update(AlertIncidents)
							.set({
								status: "resolved",
								resolvedAt: timestamp,
								holdReason: null,
								heldSince: null,
								silencedAt: null,
								...clearedAcknowledgement,
								updatedAt: timestamp,
							})
							.where(($) => [$.id.eq(incident.id), $.status.eq("open")])
							.returning("id"),
					),
				)
				if (resolved.length === 0) return false
				yield* announceResolved(
					orgId,
					normalized,
					incident,
					syntheticEvaluation,
					timestamp,
					opts.pushBudget ?? null,
				)
				return true
			}),
		)

		if (opts.resolveAll) {
			yield* dbExecute((db) =>
				db.run(PG.deleteFrom(AlertRuleStates).where(($) => [$.orgId.eq(orgId), $.ruleId.eq(ruleId)])),
			)
		} else if (staleGroupKeys.length > 0) {
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(AlertRuleStates).where(($) => [
						$.orgId.eq(orgId),
						$.ruleId.eq(ruleId),
						$.groupKey.in_(...staleGroupKeys),
					]),
				),
			)
		}

		const resolvedCount = Arr.countBy(resolveOutcomes, (ok) => ok)
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, resolvedCount)
		yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, resolvedCount)
	})

	const resolveOrphanedGroupIncidents = Effect.fn("AlertsService.resolveOrphanedGroupIncidents")(function* (
		orgId: OrgId,
		ruleId: AlertRuleId,
		normalized: NormalizedRule,
		evaluatedGroups: HashSet.HashSet<string>,
		timestamp: number,
		openIncidents: ReadonlyArray<AlertIncidentRow>,
		pushBudget: IncidentPushBudget,
	) {
		// Supplied from the tick-head prefetch instead of re-read here — this
		// was the single heaviest query shape in the service, because it read
		// the same set `processEvaluation` had already read moments earlier.
		//
		// Only incidents whose group was NOT evaluated survive the filter
		// below, and an unevaluated group is by definition one this tick wrote
		// nothing for, so the snapshot and a fresh read agree on every row that
		// matters here. What the snapshot cannot see is an incident resolved
		// out-of-band (a manual resolve via the API) since the tick began. The
		// resolve statement below is guarded on `status = 'open'` and gated on
		// its own row count so that case is a no-op rather than a duplicate
		// all-clear notification.
		const orphaned = Arr.filter(
			openIncidents,
			(i) => !HashSet.has(evaluatedGroups, i.groupKey ?? UNGROUPED_GROUP_KEY),
		)

		if (orphaned.length === 0) return

		// A group leaves the result set either because the thing it described
		// genuinely went away, or because the service stopped reporting — and
		// this path closes the incident AND fires a resolve notification, so
		// getting it wrong pages an all-clear in the middle of an ingest
		// outage.
		//
		// One probe per distinct (service scope, onset), one decision per
		// incident. A service-grouped rule probes each quiet service on its
		// own, and each incident's onset anchors its own fallback baseline: a
		// group that opened at noon must not be compared against the traffic
		// it had at 10:00, before it existed. Each orphan also carries its own
		// hold clock, so two groups that went quiet an hour apart reach their
		// ceilings an hour apart.
		const probes = new Map<string, LivenessVerdict>()
		const livenessFor = (services: ReadonlyArray<string>, openedAtMs: number) =>
			Effect.gen(function* () {
				const key = `${openedAtMs}\u0000${Arr.join(services, "\u0000")}`
				const cached = probes.get(key)
				if (cached !== undefined) return cached
				const verdict = yield* telemetryStillFlowing(
					orgId,
					normalized,
					openedAtMs,
					timestamp,
					services,
				)
				probes.set(key, verdict)
				return verdict
			})

		const resolveOutcomes = yield* Effect.forEach(orphaned, (incident) => {
			const groupKey = incident.groupKey ?? UNGROUPED_GROUP_KEY
			return Effect.gen(function* () {
				// An uptime group leaves when its monitor is relinked or deleted, never
				// because telemetry stopped, so there is nothing to probe.
				const liveness: LivenessVerdict =
					normalized.signalType === "uptime"
						? {
								dataFlowing: true,
								reason: "ok",
								observedCount: 0,
								baselineCount: 0,
								ratio: null,
								samplingDelta: null,
							}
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
					yield* recordHold(incident, gate, liveness, timestamp, null)
					return false
				}
				const syntheticEvaluation = makeSyntheticResolveEvaluation(
					normalized,
					gate.reason ?? "Auto-resolved: group no longer appears in evaluation results",
				)
				// `status = 'open'` in the predicate, plus RETURNING, is what makes
				// the prefetched snapshot safe: if this incident was resolved
				// out-of-band since the tick began, zero rows come back and we skip
				// the notification instead of paging a second all-clear. (The old
				// re-read had the same race between its own select and update; this
				// closes it rather than just narrowing it.)
				const resolved = yield* dbExecute((db) =>
					db.run(
						PG.update(AlertIncidents)
							.set({
								status: "resolved",
								resolvedAt: timestamp,
								holdReason: null,
								heldSince: null,
								silencedAt: null,
								...clearedAcknowledgement,
								updatedAt: timestamp,
							})
							.where(($) => [$.id.eq(incident.id), $.status.eq("open")])
							.returning("id"),
					),
				)
				if (resolved.length === 0) return false
				if (incident.holdReason !== null) {
					yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
				}

				// Same rule as the lifecycle core's resolution plan: an incident
				// whose trigger was flap-suppressed carries an inherited
				// notification anchor and no delivered event. Announcing its
				// all-clear would also refresh that anchor, muting the trigger of
				// every later reopen while the resolves keep arriving.
				const flapPaged =
					incident.lastDeliveredEventType == null && incident.lastNotifiedAt != null
						? yield* incidentPagedDestinations(orgId, incident.id)
						: undefined
				if (flapPaged !== undefined && flapPaged.size === 0) {
					yield* Effect.logInfo("Skipping resolve notification for flapping incident").pipe(
						Effect.annotateLogs({ ruleId, incidentId: incident.id, groupKey }),
					)
				} else {
					const resolveRule = ruleForResolve(normalized, incident)
					const silence = yield* findActiveSilence(
						orgId,
						resolveRule,
						incident.groupKey,
						incident.labelsJson,
						timestamp,
					)
					yield* queueIncidentNotifications(
						orgId,
						resolveRule,
						{
							...incident,
							status: "resolved",
							resolvedAt: timestamp,
							holdReason: null,
							heldSince: null,
							...clearedAcknowledgement,
							updatedAt: timestamp,
						},
						syntheticEvaluation,
						"resolve",
						timestamp,
						pushBudget,
						silence,
						afterHold(incident, gate.heldForMs),
						undefined,
						flapPaged,
					)
				}
				// Persist resolve deliveries before optional status-page sync so an
				// interrupted sync cannot drop the all-clear notification.
				yield* syncStatusPages(normalized.signalType, { orgId, alertIncidentId: incident.id }, (db) =>
					resolveForAlertIncident(db, {
						orgId,
						alertIncidentId: incident.id,
						at: timestamp,
					}),
				)

				yield* dbExecute((db) =>
					db.run(
						PG.deleteFrom(AlertRuleStates).where(($) => [
							$.orgId.eq(orgId),
							$.ruleId.eq(ruleId),
							$.groupKey.eq(groupKey),
						]),
					),
				)
				return true
			})
		})

		// Counts what actually resolved, not what was a candidate: an incident
		// resolved out-of-band since the tick began is skipped above and must
		// not be counted here.
		const resolvedCount = Arr.countBy(resolveOutcomes, (ok) => ok)
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, resolvedCount)
		yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, resolvedCount)
	})

	return {
		closeIncident,
		resolveIncident,
		resolveStaleIncidents,
		resolveOrphanedGroupIncidents,
	} as const
}

export type AlertIncidentResolution = ReturnType<typeof makeAlertIncidentResolution>
