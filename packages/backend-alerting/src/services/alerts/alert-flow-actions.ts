import type { AlertFlowId, EscalationChainId, StatusPageComponentId, StatusPageId } from "@maple/primitives"
import {
	type AlertDestinationId,
	type AlertFlowRunId,
	type AlertIncidentId,
	AlertPersistenceError,
	type AlertRuleId,
	type AlertSeverity,
	type OrgId,
	alertSilenceGroupBy,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertFlowRunSteps, AlertIncidents, type AlertIncidentRow } from "@maple/db/tables"
import type { MapleDbError } from "@maple/db/client"
import { Number as Num, Array as Arr, Effect, Metric, Option, Schema } from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import {
	openForFlowComponent,
	resolveForAlertIncident,
	type FlowComponentOutcome,
} from "@maple/backend-alerting/status-pages/auto-incidents"
import { WorkflowActivityCommitter } from "./pg-workflow-engine"
import { loadEscalationChain, startEscalationRun } from "./alert-escalation-runs"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { firstMatchingSilence, selectActiveSilences } from "./alert-silence-store"
import { ruleAtSeverity } from "./alert-thresholds"
import type { NormalizedRule } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertIncidentResolution, AlertRulePersistenceApi } from "./alert-incident-resolution"
import {
	clearedAcknowledgement,
	decodeAlertEscalationRunIdSync,
	decodeAlertIncidentIdSync,
	makeSyntheticResolveEvaluation,
	type EvaluatedRule,
} from "./alert-service-shared"

/** The alert operations that span rules, destinations and evaluation; the rest live on the narrow services. */
export interface AlertFlowActInput {
	readonly orgId: OrgId
	readonly flowId: AlertFlowId
	readonly flowName: string
	readonly runId: AlertFlowRunId
	/** The node acting: each node acts at most once per run, however often its tick is retried. */
	readonly nodeId: string
	/**
	 * Optional phase-scoped idempotency key when a shared node runs in a lifecycle phase
	 * (`lifecycle:<eventId>:<nodeId>`). Defaults to `nodeId`.
	 */
	readonly idempotencyKey?: string
	/** The runner's claim on the run: the act commits only while it still holds it. */
	readonly attempt: number
	readonly triggerRuleId: AlertRuleId
	readonly groupKey: string
	readonly severity: AlertSeverity
	readonly value: number | null
	/** One line for the notification: the diagnosis headline, or what the flow saw. */
	readonly detail: string | null
	readonly nowMs: number
}

export type AlertFlowAction =
	| { readonly kind: "notify"; readonly destinationIds: ReadonlyArray<AlertDestinationId> }
	| { readonly kind: "page"; readonly chainId: EscalationChainId }
	| {
			readonly kind: "status_page"
			readonly pageId: StatusPageId
			readonly componentId: StatusPageComponentId
			readonly status: "degraded" | "down"
	  }

const toFlowPersistenceError = (error: { readonly message: string }) =>
	Schema.is(AlertPersistenceError)(error)
		? error
		: new AlertPersistenceError({
				message: "An alert flow action failed",
				cause: error.message,
			})

/**
 * Executes idempotent alert-flow actions (`notify`, `page`, `status_page`), flow incident
 * resolution, and silence-gate lookups for `AlertFlowRunner`.
 */
export const makeAlertFlowActions = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly rulePersistence: AlertRulePersistenceApi
	readonly notifications: AlertIncidentNotifications
	readonly incidentResolution: AlertIncidentResolution
}) => {
	const { database, runtime, rulePersistence, notifications, incidentResolution } = options
	const { requireRuleRow, normalizeRuleRow } = rulePersistence
	const { findActiveSilence, prepareIncidentNotification, insertIncidentDeliveries } = notifications
	const { closeIncident } = incidentResolution
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	/** The run's incident, or a new one the caller inserts with its first action. */
	const flowIncident = Effect.fn("AlertsService.flowIncident")(function* (
		input: AlertFlowActInput,
		normalized: NormalizedRule,
	) {
		const existing = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select()
					.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
					.limit(1),
			),
		)
		const found = existing[0]
		if (found !== undefined) return { incident: found, isNew: false }
		const incidentId = decodeAlertIncidentIdSync(makeUuid())
		const opened = ruleAtSeverity(normalized, input.severity)
		const incident: AlertIncidentRow = {
			id: incidentId,
			orgId: input.orgId,
			ruleId: input.triggerRuleId,
			incidentKey: incidentId,
			ruleName: input.flowName,
			groupKey: input.groupKey,
			signalType: normalized.signalType,
			severity: input.severity,
			peakSeverity: input.severity,
			status: "open",
			comparator: normalized.comparator,
			threshold: opened.threshold,
			thresholdUpper: opened.thresholdUpper,
			firstTriggeredAt: input.nowMs,
			lastTriggeredAt: input.nowMs,
			resolvedAt: null,
			lastObservedValue: input.value,
			lastSampleCount: null,
			lastEvaluatedAt: input.nowMs,
			dedupeKey: `${input.orgId}:flow:${input.flowId}:${input.runId}`,
			lastDeliveredEventType: null,
			lastNotifiedAt: null,
			holdReason: null,
			heldSince: null,
			...clearedAcknowledgement,
			firstAcknowledgedAt: null,
			quietSince: null,
			errorIssueId: null,
			anomalyIncidentId: null,
			groupLabel: null,
			labelsJson: null,
			silenceId: null,
			silencedAt: null,
			flowId: input.flowId,
			flowRunId: input.runId,
			createdAt: input.nowMs,
			updatedAt: input.nowMs,
		}
		return { incident, isNew: true }
	})

	const flowAct = Effect.fn("AlertsService.flowAct")(function* (
		input: AlertFlowActInput,
		action: AlertFlowAction,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId: input.orgId,
			"maple.alert_flow.id": input.flowId,
			"maple.alert_flow.run_id": input.runId,
			"maple.alert_flow.action": action.kind,
		})
		const ruleRow = yield* requireRuleRow(input.orgId, input.triggerRuleId)
		const normalized = yield* normalizeRuleRow(ruleRow)
		const rule: NormalizedRule = {
			...ruleAtSeverity(normalized, input.severity),
			name: input.flowName,
			destinationIds: action.kind === "notify" ? action.destinationIds : [],
		}
		const evaluation: EvaluatedRule = {
			...makeSyntheticResolveEvaluation(normalized, input.detail ?? ""),
			status: "breached",
			value: input.value,
		}
		const silence = yield* findActiveSilence(input.orgId, rule, input.groupKey, null, input.nowMs)
		const committer = yield* Effect.serviceOption(WorkflowActivityCommitter)

		type FlowActTxOutcome =
			| { readonly _tag: "Adopted"; readonly incident: AlertIncidentRow }
			| {
					readonly _tag: "AlreadyActed"
					readonly incidentId: AlertIncidentId
					readonly count: number | null
					readonly statusPage: FlowComponentOutcome | null
					readonly chainMissing: boolean
			  }
			| {
					readonly _tag: "Acted"
					readonly incidentId: AlertIncidentId
					readonly count: number
					readonly statusPage: FlowComponentOutcome | null
					readonly chainMissing: boolean
					readonly insertedNew: boolean
			  }

		const executeWithIncident = (
			incident: AlertIncidentRow,
			isNew: boolean,
		): Effect.Effect<FlowActTxOutcome, AlertPersistenceError> =>
			Effect.gen(function* () {
				// A path off a resolved incident (an on-resolve notify) tells destinations it resolved,
				// and starts no chain.
				const isResolved = incident.status !== "open"
				const prepared =
					action.kind === "status_page"
						? null
						: yield* prepareIncidentNotification(
								input.orgId,
								rule,
								incident,
								evaluation,
								isResolved ? "resolve" : "trigger",
								input.nowMs,
								silence?.id ?? null,
								action.kind === "page",
							)
				const chain =
					action.kind === "page" && !isResolved
						? yield* dbExecute((db) => loadEscalationChain(db, input.orgId, action.chainId))
						: null
				const chainMissing = action.kind === "page" && !isResolved && chain === null
				const deliveries = prepared?.deliveries ?? []
				const deliveryKeySuffix = input.idempotencyKey ?? input.nodeId
				const isPhaseScopedReplay =
					input.idempotencyKey !== undefined && input.idempotencyKey !== input.nodeId
				const txOutcome = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* (): Effect.fn.Return<
							FlowActTxOutcome,
							AlertPersistenceError | MapleDbError
						> {
							let statusPageSkippedResolved = false
							if (!isNew) {
								// Lock the alert incident BEFORE locking the flow run so every action matches
								// `closeIncident`'s incident -> flow_run lock order and never AB-BA deadlocks.
								const currentIncident = yield* db.run(
									PG.from(AlertIncidents)
										.select()
										.where(($) => [$.orgId.eq(input.orgId), $.id.eq(incident.id)])
										.forUpdate()
										.limit(1),
								)
								const latest = currentIncident[0]
								if (action.kind === "status_page") {
									if (latest?.status !== "open") {
										statusPageSkippedResolved = true
									}
								} else if (
									latest !== undefined &&
									(latest.status !== "open") !== isResolved
								) {
									// Incident status flipped while we prepared the notification payload:
									// adopt the refreshed row so we re-prepare with the current status.
									return { _tag: "Adopted", incident: latest }
								}
							}
							// Locks the run: a tick whose claim lapsed acts on a run another tick now holds
							// at most after that tick commits, and then finds the attempt moved and stops.
							const held = yield* db.run(
								PG.from(AlertFlowRuns)
									.select("id")
									.where(($) => [
										$.id.eq(input.runId),
										$.attempt.eq(input.attempt),
										$.status.in_("running", "incident_open"),
									])
									.forUpdate(),
							)
							if (held.length === 0)
								return yield* new AlertPersistenceError({
									message: "The alert flow run's claim lapsed",
								})
							// A node that already acted (a retried tick) acts no more; two notify nodes to one
							// destination each send. For phase-scoped lifecycle executions of a shared node,
							// `alert_flow_activities` (keyed by phase-prefixed activity name) guards retries.
							const acted = isPhaseScopedReplay
								? []
								: yield* db.run(
										PG.from(AlertFlowRunSteps)
											.select("outcome", "outputJson")
											.where(($) => [
												$.runId.eq(input.runId),
												$.nodeId.eq(input.nodeId),
												$.outcome.in_("sent", "failed", "passed"),
											])
											.limit(1),
									)
							// A retried notify reports what its first attempt queued, so "reached nobody" holds.
							const prior = acted[0]
							if (prior !== undefined) {
								const queued = prior.outputJson?.["queued"]
								const priorStatusPage = prior.outputJson?.["statusPage"]
								const statusPage: FlowComponentOutcome | null =
									priorStatusPage === "created" ||
									priorStatusPage === "attached" ||
									priorStatusPage === "unchanged" ||
									priorStatusPage === "missing"
										? priorStatusPage
										: null
								const existingIncident = yield* db.run(
									PG.from(AlertIncidents)
										.select("id")
										.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
										.limit(1),
								)
								const incidentId = existingIncident[0]?.id ?? incident.id
								return {
									_tag: "AlreadyActed",
									incidentId,
									count:
										typeof queued === "number" ? queued : statusPage !== null ? 0 : null,
									statusPage,
									chainMissing: action.kind === "page" && prior.outcome === "failed",
								}
							}
							// Re-check inside the run lock so two parallel acts never emit payloads referencing
							// different incident IDs: if a sibling already created the incident, exit cleanly
							// and re-prepare notification/escalation payloads with the adopted incident.
							let insertedNew = false
							if (isNew) {
								const existingInsideLock = yield* db.run(
									PG.from(AlertIncidents)
										.select()
										.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
										.limit(1),
								)
								if (existingInsideLock[0] !== undefined) {
									return { _tag: "Adopted", incident: existingInsideLock[0] }
								}
								yield* db.run(
									PG.insertInto(AlertIncidents).values(incident).onConflictDoNothing(),
								)
								insertedNew = true
							}
							// Persist incidentId + acted on the run in the same transaction so a cancelled/stopped
							// run can never orphan the incident it opened.
							yield* db.run(
								PG.update(AlertFlowRuns)
									.set({
										incidentId: incident.id,
										acted: true,
										updatedAt: input.nowMs,
									})
									.where(($) => [$.id.eq(input.runId), $.attempt.eq(input.attempt)]),
							)
							yield* insertIncidentDeliveries(
								db,
								Arr.map(deliveries, (delivery) => ({
									...delivery,
									incidentId: incident.id,
									keySuffix: deliveryKeySuffix,
								})),
							)
							if (chain !== null && prepared?.payload != null)
								yield* startEscalationRun(db, {
									// Two Page nodes in one run each page their own chain.
									supersede: false,
									id: decodeAlertEscalationRunIdSync(makeUuid()),
									orgId: input.orgId,
									incidentId: incident.id,
									chain,
									severity: input.severity,
									payload: prepared.payload,
									nowMs: input.nowMs,
								})
							let shown: FlowComponentOutcome | null = null
							if (action.kind === "status_page") {
								if (statusPageSkippedResolved) {
									shown = "unchanged"
								} else {
									shown = yield* openForFlowComponent(db, {
										orgId: input.orgId,
										alertIncidentId: incident.id,
										pageId: action.pageId,
										componentId: action.componentId,
										status: action.status,
										at: input.nowMs,
									})
								}
							}
							const wrote = shown === "created" || shown === "attached" ? 1 : 0
							const count = Num.sum(Num.sum(deliveries.length, chain === null ? 0 : 1), wrote)
							const stepOutcome =
								shown === "missing" || chainMissing
									? ("failed" as const)
									: shown === "unchanged"
										? ("passed" as const)
										: action.kind === "notify" && count === 0
											? ("failed" as const)
											: ("sent" as const)
							const stepDetail =
								shown === "missing"
									? "status_page: the page or component no longer exists"
									: chainMissing
										? "page: the escalation chain no longer exists"
										: action.kind === "notify" && count === 0
											? "notify: no enabled destination to send to"
											: statusPageSkippedResolved
												? "status_page: the alert incident already resolved"
												: shown === "unchanged"
													? "status_page: the component is already on the incident"
													: `${action.kind}: ${count} queued`
							const stepOutput =
								action.kind === "notify"
									? { queued: count }
									: shown !== null
										? { statusPage: shown }
										: null
							// The marker the check above reads, in the act's own transaction.
							yield* db.run(
								PG.insertInto(AlertFlowRunSteps)
									.values({
										orgId: input.orgId,
										runId: input.runId,
										nodeId: input.nodeId,
										port: "out",
										outcome: stepOutcome,
										detail: stepDetail,
										outputJson: stepOutput,
										startedAt: input.nowMs,
										endedAt: input.nowMs,
									})
									.onConflictDoUpdate({
										target: ["runId", "nodeId"],
										set: {
											port: "out",
											outcome: stepOutcome,
											detail: stepDetail,
											outputJson: stepOutput,
											endedAt: input.nowMs,
										},
									}),
							)
							if (Option.isSome(committer)) {
								yield* committer.value.commitSuccessInTx(
									db,
									{
										port: "out",
										outcome: stepOutcome,
										detail: stepDetail,
										acted: true,
										incidentId: incident.id,
									},
									input.nowMs,
								)
							}
							return {
								_tag: "Acted",
								count,
								statusPage: shown,
								chainMissing,
								incidentId: incident.id,
								insertedNew,
							}
						}),
					),
				)
				if (txOutcome._tag === "Acted" && Option.isSome(committer)) {
					committer.value.confirmCommitted()
				}
				return txOutcome
			}).pipe(Effect.mapError(toFlowPersistenceError))

		const initial = yield* flowIncident(input, normalized)
		const first = yield* executeWithIncident(initial.incident, initial.isNew)
		const outcome = first._tag === "Adopted" ? yield* executeWithIncident(first.incident, false) : first
		if (outcome._tag === "Adopted") {
			return yield* new AlertPersistenceError({
				message: "Alert flow incident adoption did not converge",
			})
		}
		if (outcome._tag === "Acted" && outcome.insertedNew)
			yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
		return {
			incidentId: outcome.incidentId,
			queued: outcome.count,
			statusPage: outcome.statusPage,
			chainMissing: outcome.chainMissing,
		}
	}, Effect.mapError(toFlowPersistenceError))

	const flowResolve = Effect.fn("AlertsService.flowResolve")(function* (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		note: string,
		recovered: boolean,
	) {
		yield* closeIncident(orgId, incidentId, { actor: null, note, recovered }).pipe(
			Effect.asVoid,
			Effect.catchTags({
				"@maple/http/errors/AlertIncidentResolvedError": () => Effect.void,
				"@maple/http/errors/AlertIncidentNotFoundError": () => Effect.void,
			}),
		)
		const timestamp = yield* now
		yield* dbExecute((db) =>
			db.transaction(
				resolveForAlertIncident(db, {
					orgId,
					alertIncidentId: incidentId,
					at: timestamp,
					recovered,
				}),
			),
		)
	}, Effect.mapError(toFlowPersistenceError))

	const flowResolveRun = Effect.fn("AlertsService.flowResolveRun")(function* (
		orgId: OrgId,
		runId: AlertFlowRunId,
		note: string,
		recovered: boolean,
	) {
		// Select all incidents for this run regardless of status so retried cleanup still resolves
		// linked status-page incidents if the alert incident itself was already marked resolved.
		const incidents = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id")
					.where(($) => [$.orgId.eq(orgId), $.flowRunId.eq(runId)]),
			),
		)
		yield* Effect.forEach(incidents, (row) => flowResolve(orgId, row.id, note, recovered), {
			discard: true,
		})
	}, Effect.mapError(toFlowPersistenceError))

	/** A gate's silence facts: any matching silence, and one written by a maintenance window. */
	const flowSilenced = Effect.fn("AlertsService.flowSilenced")(function* (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		atMs: number,
	) {
		const ruleRow = yield* requireRuleRow(orgId, ruleId)
		const normalized = yield* normalizeRuleRow(ruleRow)
		const rows = yield* dbExecute((db) => selectActiveSilences(db, orgId, atMs))
		const scope = {
			ruleId: normalized.id,
			tags: normalized.tags,
			serviceNames: normalized.serviceNames,
			environments: normalized.environments,
			groupBy: alertSilenceGroupBy(normalized),
			groupKey,
			labels: null,
		}
		return {
			silenced: firstMatchingSilence(rows, scope) !== null,
			maintenance:
				firstMatchingSilence(
					Arr.filter(rows, (row) => row.maintenanceWindowId !== null),
					scope,
				) !== null,
		}
	}, Effect.mapError(toFlowPersistenceError))

	return { flowAct, flowResolveRun, flowSilenced } as const
}
