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
import type { MapleDb } from "@maple/db/client"
import { AlertIncidentEvents, AlertIncidents, type AlertIncidentRow, AlertRuleStates } from "@maple/db/tables"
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
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend/platform/cluster-wake"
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
import { manualResolveNote, SILENT_GROUP_RESOLVE_DETAIL } from "./delivery/resolution-notes"
import type { LivenessVerdict } from "./telemetry-liveness"
import type { AlertIncidentNotifications, NotificationPreread } from "./alert-incident-notifications"
import { selectActiveSilences } from "./alert-silence-store"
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
	type LivenessGateDecision,
	type PreparedIncidentDelivery,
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
	const {
		syncStatusPages,
		pagedDestinationsQuery,
		pagedDestinationsByIncidentQuery,
		toDestinationSet,
		incidentPagedDestinations,
		prepareIncidentDeliveries,
		prepareIncidentNotification,
		readResolvePreread,
		buildIncidentDeliveries,
		matchSilence,
		findActiveSilence,
		insertIncidentDeliveries,
		queueIncidentNotifications,
		pushQueuedNotification,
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
			const heldForMs = incident.heldSince === null ? 0 : Num.subtract(timestamp, incident.heldSince)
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

		if (toResolve.length === 0) return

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
					yield* recordHold(incident, gate, liveness, timestamp, null)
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
			gate,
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
				resolvedAt: timestamp,
				holdReason: null,
				heldSince: null,
				...clearedAcknowledgement,
				updatedAt: timestamp,
			} satisfies AlertIncidentRow,
		}))
		type Item = (typeof items)[number]
		const readRouting = (db: MapleDb, batch: Arr.NonEmptyReadonlyArray<Item>) =>
			Effect.gen(function* () {
				const preread = yield* readResolvePreread(
					db,
					orgId,
					Arr.map(batch, (item) => item.incident.id),
					Arr.flatMap(batch, (item) => item.resolveRule.destinationIds),
				)
				const flapIds = Arr.map(
					Arr.filter(batch, (item) => toldNobody(item.incident)),
					(item) => item.incident.id,
				)
				const pagedRows = Arr.isReadonlyArrayNonEmpty(flapIds)
					? yield* db.run(pagedDestinationsByIncidentQuery(orgId, flapIds))
					: []
				const silences = yield* selectActiveSilences(db, orgId, timestamp)
				return {
					preread,
					pagedByIncident: Arr.groupBy(pagedRows, (row) => row.incidentId ?? ""),
					silences,
				}
			})
		type Routing = Effect.Success<ReturnType<typeof readRouting>>
		// A flap-suppressed incident owes its all-clear only where a page reached.
		const route = (item: Item, routing: Routing, payload: PreparedIncidentDelivery["payload"]) => {
			const silence = matchSilence(
				routing.silences,
				item.resolveRule,
				item.incident.groupKey,
				item.incident.labelsJson,
			)
			// A resolve of an incident whose page a silence still owes tells nobody new.
			const silenceId =
				silence?.id ?? (item.incident.silencedAt !== null ? item.incident.silenceId : null)
			const flapPaged = toldNobody(item.incident)
				? toDestinationSet(routing.pagedByIncident[item.incident.id] ?? [])
				: undefined
			const deliveries = buildIncidentDeliveries(
				orgId,
				item.resolveRule,
				item.incident.id,
				"resolve",
				timestamp,
				silenceId,
				payload,
				routing.preread.priorDeliveries[item.incident.id] ?? [],
				routing.preread.destinations,
			)
			const owed =
				flapPaged === undefined
					? deliveries
					: Arr.filter(deliveries, (delivery) => flapPaged.has(delivery.destinationId))
			return { silenceId, flapPaged, owed }
		}
		const noPreread: NotificationPreread = { priorDeliveries: {}, destinations: new Map() }
		const allClearPayload = (item: Item, withChart: boolean) =>
			prepareIncidentNotification(
				orgId,
				item.resolveRule,
				item.resolvedIncident,
				item.evaluation,
				"resolve",
				timestamp,
				null,
				true,
				noPreread,
				withChart,
			).pipe(Effect.map((notification) => notification.payload))

		const before = yield* dbExecute((db) => readRouting(db, items))
		const prepared = yield* Effect.forEach(
			items,
			(item) =>
				Effect.map(
					route(item, before, {}).owed.length > 0
						? allClearPayload(item, true)
						: Effect.succeed(null),
					(payload) => ({ ...item, payload }),
				),
			{ concurrency: ORPHAN_PREPARE_CONCURRENCY },
		)

		// One fenced transaction resolves the batch, queues its all-clears and drops its state
		// rows, so a lost claim writes none of it. RETURNING skips an incident resolved since the
		// snapshot. An all-clear owed since the first read gets a payload here, without a chart:
		// no warehouse read runs while the claim and incident rows are locked.
		const written = yield* writeUnderClaim(claim, (db) =>
			Effect.gen(function* () {
				const resolvedRows = yield* db.run(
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
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.in_(...Arr.map(prepared, (p) => p.incident.id)),
							$.status.eq("open"),
						])
						.returning("id"),
				)
				const resolvedIds = new Set(Arr.map(resolvedRows, (row) => row.id))
				const resolved = Arr.filter(prepared, (p) => resolvedIds.has(p.incident.id))
				if (!Arr.isReadonlyArrayNonEmpty(resolved)) return []
				const routing = yield* readRouting(db, resolved)
				const outcomes = yield* Effect.forEach(resolved, (p) =>
					Effect.gen(function* () {
						const probe = route(p, routing, {})
						const payload =
							p.payload === null && probe.owed.length > 0
								? yield* allClearPayload(p, false)
								: p.payload
						const routed = route(p, routing, payload ?? {})
						return { ...p, ...routed, owed: payload === null ? [] : routed.owed }
					}),
				)
				yield* insertIncidentDeliveries(
					db,
					Arr.flatMap(outcomes, (o) => o.owed),
				)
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

		// Phones and status pages hear after the commit, best effort, as before.
		yield* Effect.forEach(
			written,
			(outcome) =>
				Effect.gen(function* () {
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
							afterHold(outcome.incident, outcome.gate.heldForMs),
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
							}),
					)
				}),
			{ concurrency: ORPHAN_PREPARE_CONCURRENCY, discard: true },
		)

		// Counts what resolved, not what was a candidate: an out-of-band resolve is not counted.
		yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, written.length)
		yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, written.length)
		yield* Effect.annotateCurrentSpan({ "maple.alert.orphans_resolved": written.length })
	})
	return {
		closeIncident,
		resolveIncident,
		resolveStaleIncidents,
		resolveOrphanedGroupIncidents,
	} as const
}

export type AlertIncidentResolution = ReturnType<typeof makeAlertIncidentResolution>
