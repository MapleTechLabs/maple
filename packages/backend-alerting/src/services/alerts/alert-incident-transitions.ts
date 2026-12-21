/**
 * Claim-fenced incident lifecycle transition executors:
 * - `executeOpenTransition`
 * - `executeContinueOrSeverityTransition` (continued, escalated, deescalated, silence catch-ups, reminders)
 * - `executeResolveTransition`
 */
import { maxSeverity, type AlertLifecyclePlan } from "@maple/alerting-core"
import type {
	AlertEventType as AlertEventTypeValue,
	AlertPersistenceError,
	AlertSeverity,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidentEvents, AlertIncidents, type AlertIncidentRow } from "@maple/db/tables"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { openForAlertIncident } from "@maple/backend-alerting/status-pages/auto-incidents"
import { Array as Arr, DateTime, Effect, Metric, Number as Num, Option, Ref } from "effect"
import {
	alignDueEscalationStep,
	endEscalationRunsAbove,
	refreshEscalationRunPayload,
	startEscalationRun,
} from "./alert-escalation-runs"
import {
	closeSignalEpisode,
	wakeFlowRunsAfterCommit,
	type RoutingFlow,
	type SignalEpisode,
} from "./alert-flow-routing"
import { nextIncidentEventTime } from "./alert-incident-event-time"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertIncidentResolution } from "./alert-incident-resolution"
import type { IncidentPushBudget } from "./alert-push-budget"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { StateWriteFn } from "./alert-rule-state-writer"
import { makeResolveRouting } from "./alert-stale-groups"
import { escalationChainFor, escalationChainTierFor, ruleAtSeverity } from "./alert-thresholds"
import type { NormalizedRule, StoredAlertRuleRow } from "./AlertRuleModel"
import {
	anomalyIncidentLabels,
	clearedAcknowledgement,
	decodeAlertEscalationRunIdSync,
	decodeAlertIncidentEventIdSync,
	decodeAlertIncidentIdSync,
	decodeAlertSeveritySync,
	incidentLabels,
	ruleForResolve,
	type EvaluatedRule,
	type RuleClaim,
} from "./alert-service-shared"

type AlertDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

export interface EvaluationOutcome {
	readonly transition: "opened" | "continued" | "escalated" | "deescalated" | "resolved" | "none"
	readonly incidentId: AlertIncidentRow["id"] | null
	readonly openedIncidentId: AlertIncidentRow["id"] | null
	readonly consecutiveBreaches: number
	readonly consecutiveHealthy: number
	readonly severity: AlertSeverity | null
}

export interface OpenTransitionInput {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly evaluation: EvaluatedRule
	readonly groupKey: string
	readonly timestamp: number
	readonly lifecycle: AlertLifecyclePlan
	readonly carriedIncidentId: AlertIncidentRow["id"] | null
	readonly claim: RuleClaim
	readonly heldOpenState: Ref.Ref<Option.Option<StateWriteFn>>
	readonly pushBudget: IncidentPushBudget
	readonly makeUuid: () => string
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
	readonly notifications: AlertIncidentNotifications
}

export const executeOpenTransition = Effect.fnUntraced(function* (input: OpenTransitionInput) {
	const {
		row,
		normalized,
		evaluation,
		groupKey,
		timestamp,
		lifecycle,
		carriedIncidentId,
		claim,
		heldOpenState,
		pushBudget,
		makeUuid,
		writeUnderClaim,
		notifications,
	} = input
	const {
		syncStatusPages,
		pushIncidentNotification,
		prepareIncidentNotification,
		prepareEscalationStart,
		findActiveSilence,
		insertIncidentDeliveries,
	} = notifications

	const incidentId = decodeAlertIncidentIdSync(makeUuid())
	const inheritedNotificationAt = lifecycle.inheritedNotificationAtMs ?? null
	const openedRule = ruleAtSeverity(normalized, lifecycle.severity ?? normalized.severity)
	// An anomaly rule's incident links the anomaly it observed and shares its issue.
	const anomalyLink = evaluation.anomaly ?? null
	const labels = anomalyLink === null ? null : anomalyIncidentLabels(anomalyLink)
	const announces = lifecycle.notificationSuppression !== "flapping" && lifecycle.eventType === "trigger"
	const silence = announces
		? yield* findActiveSilence(row.orgId, openedRule, groupKey, labels, timestamp)
		: null
	const incident: AlertIncidentRow = {
		id: incidentId,
		orgId: row.orgId,
		ruleId: row.id,
		incidentKey: incidentId,
		ruleName: row.name,
		groupKey,
		signalType: normalized.signalType,
		severity: openedRule.severity,
		peakSeverity: openedRule.severity,
		status: "open",
		comparator: normalized.comparator,
		threshold: openedRule.threshold,
		thresholdUpper: openedRule.thresholdUpper,
		firstTriggeredAt: timestamp,
		lastTriggeredAt: timestamp,
		resolvedAt: null,
		lastObservedValue: evaluation.value,
		lastSampleCount: evaluation.sampleCount,
		lastEvaluatedAt: timestamp,
		dedupeKey: `${row.orgId}:${row.id}:${groupKey}`,
		lastDeliveredEventType: null,
		lastNotifiedAt: inheritedNotificationAt,
		holdReason: null,
		heldSince: null,
		...clearedAcknowledgement,
		firstAcknowledgedAt: null,
		quietSince: null,
		errorIssueId: anomalyLink?.errorIssueId ?? null,
		anomalyIncidentId: anomalyLink?.anomalyIncidentId ?? null,
		groupLabel: anomalyLink?.groupLabel ?? evaluation.groupLabel ?? null,
		labelsJson: labels,
		silenceId: silence?.id ?? null,
		silencedAt: silence === null ? null : timestamp,
		flowId: null,
		flowRunId: null,
		createdAt: timestamp,
		updatedAt: timestamp,
	}

	// The trigger's delivery rows commit with the incident. Queued after
	// it, a failure in between left an open incident that never paged:
	// the next tick sees it open and plans `continued`. Prepared first so
	// the slow reads stay outside the claim lock; a failure here leaves
	// nothing open, and the next tick opens it again.
	const prepared = announces
		? yield* prepareIncidentNotification(
				row.orgId,
				openedRule,
				incident,
				evaluation,
				"trigger",
				timestamp,
				silence?.id ?? null,
				escalationChainFor(normalized.thresholds, openedRule.severity) !== null,
			)
		: null
	const deliveries = prepared?.deliveries ?? []
	// A flap-suppressed open still starts the chain, past its first step: the incident
	// it re-opens already paged step 1, and the later steps must still follow.
	const flapped = lifecycle.notificationSuppression === "flapping"
	const escalation =
		announces || flapped
			? yield* prepareEscalationStart(
					escalationChainTierFor(normalized.thresholds, openedRule.severity),
					row.orgId,
					normalized,
					openedRule.severity,
					incident,
					evaluation,
					timestamp,
					prepared,
				)
			: null

	// `alert_incidents_rule_open_group_idx` allows one open incident per
	// (org, rule, group). `writeUnderClaim` stops a tick whose claim
	// expired; this is the backstop for the tick that re-claimed it,
	// whose tick-head prefetch can predate the open. The loser lands
	// here and must not notify. The group's state row commits with the open
	// either way, under the same fence, so a lost claim writes neither.
	const openState = yield* Ref.get(heldOpenState)
	const inserted = yield* writeUnderClaim(claim, (db) =>
		db.run(PG.insertInto(AlertIncidents).values(incident).onConflictDoNothing().returning("id")).pipe(
			Effect.tap((rows) =>
				rows.length === 0
					? Effect.void
					: Effect.andThen(
							insertIncidentDeliveries(db, deliveries),
							escalation === null
								? Effect.void
								: startEscalationRun(db, {
										id: decodeAlertEscalationRunIdSync(makeUuid()),
										orgId: row.orgId,
										incidentId,
										...escalation,
										nowMs: timestamp,
										firstStepSent: flapped,
									}),
						),
			),
			Effect.tap(() =>
				Option.match(openState, {
					onNone: () => Effect.void,
					onSome: (writeState) => writeState(db),
				}),
			),
		),
	)
	yield* Ref.set(heldOpenState, Option.none())
	if (inserted.length === 0) {
		yield* Effect.logWarning("Skipped duplicate incident open: another worker won the race").pipe(
			Effect.annotateLogs({ ruleId: row.id, groupKey }),
		)
		return {
			transition: "none" as const,
			incidentId: carriedIncidentId,
			openedIncidentId: null,
			consecutiveBreaches: lifecycle.state.consecutiveBreaches,
			consecutiveHealthy: lifecycle.state.consecutiveHealthy,
			severity: lifecycle.severity,
		}
	}
	// Only an outage reaches a status page: a warning (an expiring certificate) stays internal.
	yield* syncStatusPages(
		openedRule.severity === "critical" ? normalized.signalType : null,
		{ orgId: row.orgId, alertIncidentId: incidentId },
		(db) =>
			openForAlertIncident(db, {
				orgId: row.orgId,
				ruleId: row.id,
				alertIncidentId: incidentId,
				at: timestamp,
			}),
	)
	if (lifecycle.notificationSuppression === "flapping") {
		yield* Effect.logInfo("Skipping trigger notification for flapping incident").pipe(
			Effect.annotateLogs({
				ruleId: row.id,
				incidentId,
				groupKey,
				priorNotifiedAt:
					inheritedNotificationAt === null
						? undefined
						: DateTime.formatIso(DateTime.makeUnsafe(inheritedNotificationAt)),
			}),
		)
	} else if (silence !== null) {
		yield* Metric.update(AlertingMetrics.notificationsSilencedTotal, 1)
		yield* Effect.logInfo("Alert trigger held back by a silence").pipe(
			Effect.annotateLogs({
				ruleId: row.id,
				incidentId,
				groupKey,
				silenceId: silence.id,
			}),
		)
	} else if (lifecycle.eventType === "trigger") {
		yield* pushIncidentNotification(
			row.orgId,
			openedRule,
			incident,
			evaluation,
			lifecycle.eventType,
			timestamp,
			pushBudget,
			null,
		)
	}
	return {
		transition: lifecycle.transition,
		incidentId,
		openedIncidentId: incidentId,
		consecutiveBreaches: lifecycle.state.consecutiveBreaches,
		consecutiveHealthy: lifecycle.state.consecutiveHealthy,
		severity: lifecycle.severity,
	}
})

export interface ContinueOrSeverityTransitionInput {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly evaluation: EvaluatedRule
	readonly groupKey: string
	readonly timestamp: number
	readonly openIncident: AlertIncidentRow
	readonly lifecycle: AlertLifecyclePlan
	readonly severityChanged: boolean
	readonly claim: RuleClaim
	readonly pushBudget: IncidentPushBudget
	readonly now: Effect.Effect<number>
	readonly makeUuid: () => string
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
	readonly notifications: AlertIncidentNotifications
}

export const executeContinueOrSeverityTransition = Effect.fnUntraced(function* (
	input: ContinueOrSeverityTransitionInput,
) {
	const {
		row,
		normalized,
		evaluation,
		groupKey,
		timestamp,
		openIncident,
		lifecycle,
		severityChanged,
		claim,
		pushBudget,
		now,
		makeUuid,
		writeUnderClaim,
		notifications,
	} = input
	const {
		pushIncidentNotification,
		prepareIncidentNotification,
		prepareIncidentDeliveries,
		prepareEscalationStart,
		findActiveSilence,
		insertIncidentDeliveries,
		pushQueuedNotification,
	} = notifications

	const severity = lifecycle.severity ?? decodeAlertSeveritySync(openIncident.severity)
	const peakSeverity = maxSeverity(
		severity,
		decodeAlertSeveritySync(openIncident.peakSeverity ?? openIncident.severity),
	)
	// A severity change reaches everyone notified so far; a reminder only the current tier.
	const tierRule = ruleAtSeverity(normalized, severity, severityChanged ? peakSeverity : null)
	// A silence holds back the reminder; once every matching silence has ended,
	// the first breaching check sends the page it held back, exactly once.
	const isEscalated = lifecycle.transition === "escalated"
	const owed = openIncident.silencedAt !== null
	const planned =
		lifecycle.eventType === "renotify" || lifecycle.eventType === "trigger" ? lifecycle.eventType : null
	const silence =
		planned !== null || owed
			? yield* findActiveSilence(
					row.orgId,
					tierRule,
					groupKey,
					incidentLabels(evaluation, openIncident),
					timestamp,
				)
			: null
	// An acknowledged incident gets no reminder, so no catch-up either; `silencedAt` stays,
	// so an escalation that clears the ack still sends the page that was held back.
	// An escalation always clears any standing ack and settles an owed silence itself.
	const catchUp = !isEscalated && owed && silence === null && openIncident.acknowledgedAt === null
	const notifyEvent: AlertEventTypeValue | null =
		silence !== null
			? null
			: catchUp
				? planned === "trigger" || openIncident.lastDeliveredEventType === null
					? "trigger"
					: "renotify"
				: planned
	const refreshedIncident = {
		...openIncident,
		severity,
		peakSeverity,
		threshold: tierRule.threshold,
		thresholdUpper: tierRule.thresholdUpper,
		lastTriggeredAt: timestamp,
		lastObservedValue: evaluation.value,
		lastSampleCount: evaluation.sampleCount,
		lastEvaluatedAt: timestamp,
		holdReason: null,
		heldSince: null,
		updatedAt: timestamp,
	}
	// An escalation's trigger is prepared once: it pages the tier and starts the tier's own
	// chain. A chain it only inherits from a lower tier carries on with the new payload (and
	// resumes, since the escalation clears the ack), or starts again when it had run out.
	const escalatedNotification =
		isEscalated && lifecycle.eventType === "trigger"
			? yield* prepareIncidentNotification(
					row.orgId,
					tierRule,
					silence === null ? { ...refreshedIncident, silencedAt: null } : refreshedIncident,
					evaluation,
					"trigger",
					timestamp,
					silence?.id ?? null,
					true,
				)
			: null
	// Back down a tier, a chain that keeps running tells its next step of the breach as it
	// stands now, not of the higher one that ended.
	const deescalatedPayload =
		lifecycle.transition === "deescalated"
			? (yield* prepareIncidentNotification(
					row.orgId,
					tierRule,
					refreshedIncident,
					evaluation,
					"trigger",
					timestamp,
					null,
					true,
				)).payload
			: null
	const escalation =
		escalatedNotification !== null
			? yield* prepareEscalationStart(
					escalationChainTierFor(normalized.thresholds, severity),
					row.orgId,
					normalized,
					severity,
					refreshedIncident,
					evaluation,
					timestamp,
					escalatedNotification,
				)
			: null
	// `status = 'open'` plus RETURNING: the prefetch can predate a resolve
	// by a tick that held this rule before us, and a resolved incident
	// must not be refreshed or renotified.
	// Delivery rows for catch-ups, escalations, and reminders all commit inside
	// `writeUnderClaim`, matching `opened`/`resolved`: a failure after the refresh
	// would otherwise advance severity or `lastNotifiedAt` and permanently drop the page.
	const catchUpDeliveries =
		catchUp && notifyEvent !== null
			? yield* prepareIncidentDeliveries(
					row.orgId,
					tierRule,
					{ ...refreshedIncident, silencedAt: null },
					evaluation,
					notifyEvent,
					timestamp,
					null,
				)
			: []
	const renotifyDeliveries =
		!isEscalated && !catchUp && notifyEvent === "renotify"
			? yield* prepareIncidentDeliveries(
					row.orgId,
					tierRule,
					{ ...refreshedIncident, silencedAt: null },
					evaluation,
					"renotify",
					timestamp,
					null,
				)
			: []
	const silencedRenotifyDeliveries =
		!isEscalated && silence !== null && planned !== null && !owed
			? yield* prepareIncidentDeliveries(
					row.orgId,
					tierRule,
					refreshedIncident,
					evaluation,
					planned,
					timestamp,
					silence.id,
				)
			: []
	// An escalation clears whatever ack stands when it commits, decided in SQL rather
	// than from the prefetch, which a human ack or unack may have overtaken.
	const refreshed = yield* writeUnderClaim(claim, (db) =>
		Effect.gen(function* () {
			const updated = yield* db.run(
				PG.update(AlertIncidents)
					.set(($) => ({
						// A rule edit can remap the severity without a transition.
						...(severity !== openIncident.severity
							? {
									severity,
									peakSeverity,
									threshold: tierRule.threshold,
									thresholdUpper: tierRule.thresholdUpper,
								}
							: undefined),
						lastTriggeredAt: timestamp,
						lastObservedValue: evaluation.value,
						lastSampleCount: evaluation.sampleCount,
						lastEvaluatedAt: timestamp,
						holdReason: null,
						heldSince: null,
						updatedAt: timestamp,
						// An unsilenced escalation clears any standing ack in this same
						// transaction, so it unconditionally settles `silencedAt` and advances
						// `lastNotifiedAt`. Reminders and catch-ups advance `lastNotifiedAt`
						// only in their own `acknowledgedAt IS NULL` conditional updates below.
						...(isEscalated && lifecycle.advanceNotificationAnchor && silence === null
							? {
									lastNotifiedAt: PG.greatest(
										$.lastNotifiedAt,
										PG.typedValue(AlertIncidents.columns.lastNotifiedAt, timestamp),
									),
								}
							: undefined),
						...(isEscalated && silence === null ? { silencedAt: null } : undefined),
						// The first page this silence holds back is owed from now on; written
						// with the refresh, under the claim, so it cannot be lost apart from it.
						...(silence !== null && planned !== null && !owed
							? { silenceId: silence.id, silencedAt: timestamp }
							: undefined),
					}))
					.where(($) => [$.id.eq(openIncident.id), $.status.eq("open")])
					.returning("id"),
			)
			// The catch-up is claimed in SQL: an ack that committed after the prefetch keeps
			// the page owed and unsent, rather than racing it out.
			const caughtUp =
				updated.length > 0 && catchUp
					? yield* db.run(
							PG.update(AlertIncidents)
								.set(($) => ({
									silencedAt: null,
									// Never behind a delivery that stamped the incident since the prefetch.
									lastNotifiedAt: PG.greatest(
										$.lastNotifiedAt,
										PG.typedValue(AlertIncidents.columns.lastNotifiedAt, timestamp),
									),
								}))
								.where(($) => [
									$.id.eq(openIncident.id),
									$.status.eq("open"),
									$.acknowledgedAt.isNull(),
									$.silencedAt.isNotNull(),
								])
								.returning("id"),
						)
					: []
			if (caughtUp.length > 0 && catchUpDeliveries.length > 0)
				yield* insertIncidentDeliveries(db, catchUpDeliveries)
			// A non-escalation reminder is claimed atomically in SQL: an ack that committed
			// after the prefetch leaves `lastNotifiedAt` untouched and inserts no deliveries.
			const renotified =
				updated.length > 0 && !isEscalated && !catchUp && notifyEvent === "renotify"
					? yield* db.run(
							PG.update(AlertIncidents)
								.set(($) => ({
									silencedAt: null,
									lastNotifiedAt: PG.greatest(
										$.lastNotifiedAt,
										PG.typedValue(AlertIncidents.columns.lastNotifiedAt, timestamp),
									),
								}))
								.where(($) => [
									$.id.eq(openIncident.id),
									$.status.eq("open"),
									$.acknowledgedAt.isNull(),
								])
								.returning("id"),
						)
					: []
			if (renotified.length > 0 && renotifyDeliveries.length > 0)
				yield* insertIncidentDeliveries(db, renotifyDeliveries)
			if (
				updated.length > 0 &&
				isEscalated &&
				escalatedNotification !== null &&
				escalatedNotification.deliveries.length > 0 &&
				(silence === null || !owed)
			) {
				yield* insertIncidentDeliveries(db, escalatedNotification.deliveries)
			}
			if (
				updated.length > 0 &&
				!isEscalated &&
				silence !== null &&
				planned !== null &&
				!owed &&
				silencedRenotifyDeliveries.length > 0
			) {
				yield* insertIncidentDeliveries(db, silencedRenotifyDeliveries)
			}
			// The chain's due step goes out keyed to the catch-up (or unsilenced escalation),
			// so a destination in both is paged once.
			if (caughtUp.length > 0 || (updated.length > 0 && isEscalated && owed && silence === null))
				yield* alignDueEscalationStep(db, {
					orgId: row.orgId,
					incidentId: openIncident.id,
					atMs: timestamp,
				})
			const result = {
				updated,
				isCatchUpSent: caughtUp.length > 0,
				isRenotified: renotified.length > 0,
			}
			if (updated.length === 0) return result
			// Back down a tier, the higher tier's chain stops paging its on-call.
			if (lifecycle.transition === "deescalated") {
				yield* endEscalationRunsAbove(db, {
					orgId: row.orgId,
					incidentId: openIncident.id,
					severity,
					nowMs: timestamp,
				})
				if (deescalatedPayload !== null) {
					yield* refreshEscalationRunPayload(db, {
						orgId: row.orgId,
						incidentId: openIncident.id,
						payload: deescalatedPayload,
						nowMs: timestamp,
					})
				}
			}
			if (!isEscalated) return result
			const inherited = escalation !== null && escalation.severity !== severity
			const carriedOn =
				(escalation === null || inherited) && escalatedNotification?.payload != null
					? yield* refreshEscalationRunPayload(db, {
							orgId: row.orgId,
							incidentId: openIncident.id,
							payload: escalatedNotification.payload,
							nowMs: timestamp,
						})
					: []
			if (escalation !== null && (!inherited || carriedOn.length === 0)) {
				yield* startEscalationRun(db, {
					id: decodeAlertEscalationRunIdSync(makeUuid()),
					orgId: row.orgId,
					incidentId: openIncident.id,
					...escalation,
					nowMs: timestamp,
				})
			}
			const cleared = yield* db.run(
				PG.update(AlertIncidents)
					.set(clearedAcknowledgement)
					.where(($) => [
						$.id.eq(openIncident.id),
						$.status.eq("open"),
						$.acknowledgedAt.isNotNull(),
					])
					.returning("id"),
			)
			if (cleared.length > 0) {
				// Stamped at the write, not the tick's start: an ack that committed during
				// the evaluation must not sort after the event that cleared it.
				const writeTime = yield* now
				const clearedAt = yield* nextIncidentEventTime(
					db,
					row.orgId,
					openIncident.id,
					Num.max(timestamp, writeTime),
					openIncident.firstTriggeredAt,
				)
				yield* db.run(
					PG.insertInto(AlertIncidentEvents).values({
						id: decodeAlertIncidentEventIdSync(makeUuid()),
						orgId: row.orgId,
						incidentId: openIncident.id,
						type: "ack_cleared",
						actorUserId: null,
						actorName: null,
						source: null,
						createdAt: clearedAt,
					}),
				)
			}
			return result
		}),
	)
	if (refreshed.updated.length === 0) {
		return {
			transition: "none" as const,
			incidentId: null,
			openedIncidentId: null,
			consecutiveBreaches: lifecycle.state.consecutiveBreaches,
			consecutiveHealthy: lifecycle.state.consecutiveHealthy,
			severity: lifecycle.severity,
		}
	}
	if (catchUp && !refreshed.isCatchUpSent) {
		yield* Effect.logInfo("Held-back page stays owed: the incident was acknowledged").pipe(
			Effect.annotateLogs({
				ruleId: row.id,
				incidentId: openIncident.id,
				groupKey,
			}),
		)
	} else if (!isEscalated && notifyEvent === "renotify" && !catchUp && !refreshed.isRenotified) {
		yield* Effect.logInfo("Reminder not sent: the incident was acknowledged during this check").pipe(
			Effect.annotateLogs({
				ruleId: row.id,
				incidentId: openIncident.id,
				groupKey,
			}),
		)
	} else if (notifyEvent !== null) {
		if (catchUp) {
			yield* Metric.update(AlertingMetrics.silenceCatchUpsTotal, 1)
			yield* Effect.logInfo("Silence ended on an open incident: sending the held-back page").pipe(
				Effect.annotateLogs({
					ruleId: row.id,
					incidentId: openIncident.id,
					groupKey,
				}),
			)
		}
		// Delivery rows were written atomically with the refresh; only the phone push is left.
		yield* pushIncidentNotification(
			row.orgId,
			tierRule,
			{ ...refreshedIncident, silencedAt: null },
			evaluation,
			notifyEvent,
			timestamp,
			pushBudget,
			null,
		)
	} else if (silence !== null && planned !== null && !owed) {
		// The first held-back page's rows were written with the refresh; record the silence metric/log.
		yield* pushQueuedNotification(
			row.orgId,
			tierRule,
			refreshedIncident,
			evaluation,
			planned,
			timestamp,
			pushBudget,
			silence.id,
			isEscalated ? (escalatedNotification?.deliveries ?? []) : silencedRenotifyDeliveries,
			null,
		)
	}
	return {
		transition: lifecycle.transition,
		incidentId: openIncident.id,
		openedIncidentId: null,
		consecutiveBreaches: lifecycle.state.consecutiveBreaches,
		consecutiveHealthy: lifecycle.state.consecutiveHealthy,
		severity: lifecycle.severity,
	}
})

export interface ResolveTransitionInput {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly openIncident: AlertIncidentRow
	readonly resolveEvaluation: EvaluatedRule
	readonly heldForMs: number
	readonly timestamp: number
	readonly lifecycle: AlertLifecyclePlan
	readonly shadowFlows: ReadonlyArray<RoutingFlow>
	readonly episode: SignalEpisode
	readonly refreshOnResolve: StateWriteFn | undefined
	readonly claim: RuleClaim
	readonly pushBudget: IncidentPushBudget
	readonly dbExecute: AlertDbExecute
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
	readonly notifications: AlertIncidentNotifications
	readonly incidentResolution: AlertIncidentResolution
}

export const executeResolveTransition = Effect.fnUntraced(function* (input: ResolveTransitionInput) {
	const {
		row,
		normalized,
		openIncident,
		resolveEvaluation,
		heldForMs,
		timestamp,
		lifecycle,
		shadowFlows,
		episode,
		refreshOnResolve,
		claim,
		pushBudget,
		dbExecute,
		writeUnderClaim,
		notifications,
		incidentResolution,
	} = input

	const resolvedIncident = {
		...openIncident,
		status: "resolved" as const,
		resolvedAt: Num.max(timestamp, openIncident.firstTriggeredAt),
		lastObservedValue: resolveEvaluation.value,
		lastSampleCount: resolveEvaluation.sampleCount,
		lastEvaluatedAt: timestamp,
		holdReason: null,
		heldSince: null,
		...clearedAcknowledgement,
		updatedAt: timestamp,
	}
	const item = {
		incident: {
			...openIncident,
			labelsJson: incidentLabels(resolveEvaluation, openIncident),
		},
		resolvedIncident,
		evaluation: resolveEvaluation,
		resolveRule: ruleForResolve(normalized, openIncident),
		heldForMs: Num.max(0, heldForMs),
	}
	const routing = makeResolveRouting(notifications, row.orgId, timestamp)
	const before = yield* dbExecute((db) => routing.readRouting(db, [item]))
	const prepared = yield* routing.prepare(item, before)
	// A failed all-clear insert must leave the incident open for the next healthy check.
	const resolved = yield* writeUnderClaim(claim, (db) =>
		Effect.gen(function* () {
			const rows = yield* db.run(
				PG.update(AlertIncidents)
					.set({
						status: "resolved",
						resolvedAt: resolvedIncident.resolvedAt,
						lastObservedValue: resolveEvaluation.value,
						lastSampleCount: resolveEvaluation.sampleCount,
						lastEvaluatedAt: timestamp,
						holdReason: null,
						heldSince: null,
						silencedAt: null,
						...clearedAcknowledgement,
						updatedAt: timestamp,
					})
					.where(($) => [$.id.eq(openIncident.id), $.status.eq("open")])
					.returning("id"),
			)
			if (rows.length === 0) return null
			if (refreshOnResolve) yield* refreshOnResolve(db)
			const [outcome] = yield* routing.queue(db, [prepared])
			const woken = Arr.isReadonlyArrayNonEmpty(shadowFlows)
				? yield* closeSignalEpisode(db, episode)
				: []
			return { outcome, woken }
		}),
	)
	if (resolved === null) {
		return {
			transition: "none" as const,
			incidentId: null,
			openedIncidentId: null,
			consecutiveBreaches: lifecycle.state.consecutiveBreaches,
			consecutiveHealthy: lifecycle.state.consecutiveHealthy,
			severity: lifecycle.severity,
		}
	}
	yield* wakeFlowRunsAfterCommit(row.orgId, resolved.woken)
	yield* incidentResolution.announceResolved(row.orgId, normalized, resolved.outcome, timestamp, pushBudget)
	return {
		transition: lifecycle.transition,
		incidentId: openIncident.id,
		openedIncidentId: null,
		consecutiveBreaches: lifecycle.state.consecutiveBreaches,
		consecutiveHealthy: lifecycle.state.consecutiveHealthy,
		severity: lifecycle.severity,
	}
})
