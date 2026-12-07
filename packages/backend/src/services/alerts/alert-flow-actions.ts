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
import { Array as Arr, Effect, Metric, Schema } from "effect"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import {
	openForFlowComponent,
	resolveForAlertIncident,
} from "@maple/backend/services/status-pages/auto-incidents"
import { loadEscalationChain, startEscalationRun } from "./alert-escalation-runs"
import { makePersistenceError } from "./alert-persistence"
import { firstMatchingSilence, selectActiveSilences } from "./alert-silence-store"
import { ruleAtSeverity } from "./alert-thresholds"
import type { NormalizedRule } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "./AlertRuntime"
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
		const { incident, isNew } = yield* flowIncident(input, normalized)
		// A path off a resolved incident (an on-resolve notify) tells destinations it resolved,
		// and starts no chain.
		const isResolved = incident.status !== "open"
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
		const deliveries = prepared?.deliveries ?? []
		const outcome = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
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
					// destination each send.
					const acted = yield* db.run(
						PG.from(AlertFlowRunSteps)
							.select("outputJson")
							.where(($) => [
								$.runId.eq(input.runId),
								$.nodeId.eq(input.nodeId),
								$.outcome.eq("sent"),
							])
							.limit(1),
					)
					// A retried notify reports what its first attempt queued, so "reached nobody" holds.
					const prior = acted[0]
					if (prior !== undefined) {
						const queued = prior.outputJson?.["queued"]
						return typeof queued === "number" ? { count: queued, statusPage: null } : null
					}
					if (isNew)
						yield* db.run(PG.insertInto(AlertIncidents).values(incident).onConflictDoNothing())
					yield* insertIncidentDeliveries(
						db,
						Arr.map(deliveries, (delivery) => ({ ...delivery, keySuffix: input.nodeId })),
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
					const shown =
						action.kind === "status_page"
							? yield* openForFlowComponent(db, {
									orgId: input.orgId,
									alertIncidentId: incident.id,
									pageId: action.pageId,
									componentId: action.componentId,
									status: action.status,
									at: input.nowMs,
								})
							: null
					const wrote = shown === "created" || shown === "attached" ? 1 : 0
					const count = deliveries.length + (chain === null ? 0 : 1) + wrote
					// The marker the check above reads, in the act's own transaction.
					yield* db.run(
						PG.insertInto(AlertFlowRunSteps)
							.values({
								orgId: input.orgId,
								runId: input.runId,
								nodeId: input.nodeId,
								port: "out",
								outcome: "sent",
								detail: null,
								outputJson: action.kind === "notify" ? { queued: count } : null,
								startedAt: input.nowMs,
								endedAt: input.nowMs,
							})
							.onConflictDoUpdate({
								target: ["runId", "nodeId"],
								set: {
									port: "out",
									outcome: "sent",
									outputJson: action.kind === "notify" ? { queued: count } : null,
									endedAt: input.nowMs,
								},
							}),
					)
					return { count, statusPage: shown }
				}),
			),
		)
		if (isNew) yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
		return {
			incidentId: incident.id,
			queued: outcome === null ? null : outcome.count,
			statusPage: outcome === null ? null : outcome.statusPage,
		}
	}, Effect.mapError(toFlowPersistenceError))

	const flowResolve = Effect.fn("AlertsService.flowResolve")(function* (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		note: string,
	) {
		yield* closeIncident(orgId, incidentId, { actor: null, note }).pipe(
			Effect.asVoid,
			Effect.catchTags({
				"@maple/http/errors/AlertIncidentResolvedError": () => Effect.void,
				"@maple/http/errors/AlertIncidentNotFoundError": () => Effect.void,
			}),
		)
		const timestamp = yield* now
		yield* dbExecute((db) =>
			db.transaction(
				resolveForAlertIncident(db, { orgId, alertIncidentId: incidentId, at: timestamp }),
			),
		)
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

	return { flowAct, flowResolve, flowSilenced } as const
}
