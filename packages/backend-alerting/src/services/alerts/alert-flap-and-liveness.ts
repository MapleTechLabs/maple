/**
 * Suppression and hold gates during alert evaluation:
 * - quiet-after-manual-resolve gating (`checkOrClearQuietAfterManualResolve`)
 * - flap-history lookup (`applyFlapSuppression`)
 * - telemetry liveness hold / synthetic resolve gating (`applyTelemetryLivenessGate`)
 */
import { planAlertLifecycle, type AlertLifecycleInput, type AlertLifecyclePlan } from "@maple/alerting-core"
import { costBudgetPeriodWindow } from "@maple/domain/cost-budget"
import type { AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertIncidents,
	AlertMemberNotifications,
	type AlertIncidentRow,
} from "@maple/db/tables"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { SKIPPED_POST_PREFIX } from "@maple/backend-notifications/alert-delivery-rows"
import { Array as Arr, Effect, Number as Num, String as Str } from "effect"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { NormalizedRule, StoredAlertRuleRow } from "./AlertRuleModel"
import {
	decodeAlertSeveritySync,
	endsQuiet,
	flapWindowMinutesFor,
	makeSyntheticResolveEvaluation,
	type EvaluatedRule,
	type RuleClaim,
	type TickPrefetch,
} from "./alert-service-shared"

type AlertDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

/**
 * Someone resolved this group's incident by hand while it still breached: it opens nothing
 * (no incident, no flow episode) until a check that is well, or reads nothing, lifts that.
 */
export const checkOrClearQuietAfterManualResolve = Effect.fnUntraced(function* (input: {
	readonly row: StoredAlertRuleRow
	readonly groupKey: string
	readonly openIncident: AlertIncidentRow | null | undefined
	readonly evaluation: EvaluatedRule
	readonly lifecycle: AlertLifecyclePlan
	readonly claim: RuleClaim
	readonly prefetch: TickPrefetch
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
}) {
	const { row, groupKey, openIncident, evaluation, lifecycle, claim, prefetch, writeUnderClaim } = input
	const quietIds = openIncident == null ? prefetch.quietFor(row.orgId, row.id, groupKey) : []
	if (!Arr.isReadonlyArrayNonEmpty(quietIds)) return false
	if (endsQuiet(evaluation)) {
		yield* writeUnderClaim(claim, (db) =>
			db.run(
				PG.update(AlertIncidents)
					.set({ quietSince: null })
					.where(($) => [$.orgId.eq(row.orgId), $.id.in_(...quietIds)]),
			),
		)
		return false
	}
	if (lifecycle.transition !== "opened") return false
	yield* Effect.annotateCurrentSpan("maple.alert.quiet_after_manual_resolve", true)
	return true
})

/**
 * Queries prior resolved incidents and their delivery/member-page outcomes when a new incident is
 * ready to open, then re-runs `planAlertLifecycle` with flap-suppression context.
 */
export const applyFlapSuppression = Effect.fnUntraced(function* (input: {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly groupKey: string
	readonly timestamp: number
	readonly lifecycleInput: AlertLifecycleInput
	readonly dbExecute: AlertDbExecute
}) {
	const { row, normalized, groupKey, timestamp, lifecycleInput, dbExecute } = input
	// A budget's incident from an earlier period is no flap of this one's: its
	// resolve must not mute the new period's trigger.
	const flapsSince =
		normalized.costBudget === null
			? 0
			: costBudgetPeriodWindow(normalized.costBudget.period, timestamp).startMs
	const priorNotified =
		(yield* dbExecute((db) =>
			db.run(
				PG.from(AlertIncidents)
					.select("id", "lastNotifiedAt", "severity", "peakSeverity")
					.where(($) => [
						$.orgId.eq(row.orgId),
						$.ruleId.eq(row.id),
						$.groupKey.eq(groupKey),
						$.status.eq("resolved"),
						$.firstTriggeredAt.gte(flapsSince),
						$.lastNotifiedAt.isNotNull(),
						$.lastNotifiedAt.gte(
							Num.subtract(
								timestamp,
								Num.multiply(flapWindowMinutesFor(normalized, groupKey), 60_000),
							),
						),
					])
					.orderBy(["lastNotifiedAt", "desc"])
					.limit(1),
			),
		))[0] ?? null
	// An earlier incident that reached nobody (every page failed or was dropped, or it
	// queued none) told nobody: its all-clear is no reason to open this one quietly.
	const priorPages =
		priorNotified === null
			? []
			: yield* dbExecute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("status", "providerMessage")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.incidentId.eq(priorNotified.id),
								$.eventType.in_("trigger", "renotify"),
							]),
					),
				)
	// A chat post skipped because the workspace has notifications off is stored as a
	// success with nothing posted: nobody heard that one either.
	const isUnheard = !Arr.some(
		priorPages,
		(page) =>
			page.status === "success" && !Str.startsWith(SKIPPED_POST_PREFIX)(page.providerMessage ?? ""),
	)
	// A chain that pages people leaves no delivery row: its pages are read too.
	const priorPeoplePaged =
		priorNotified === null || !isUnheard
			? []
			: yield* dbExecute((db) =>
					db.run(
						PG.from(AlertMemberNotifications)
							.select("id")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.incidentId.eq(priorNotified.id),
								$.status.eq("sent"),
							])
							.limit(1),
					),
				)
	const neverPaged = isUnheard && priorPeoplePaged.length === 0
	return yield* planAlertLifecycle({
		...lifecycleInput,
		flapWindowMinutes: flapWindowMinutesFor(normalized, groupKey),
		previousNotificationAtMs: neverPaged ? null : (priorNotified?.lastNotifiedAt ?? null),
		previousNotificationSeverity:
			priorNotified === null
				? null
				: decodeAlertSeveritySync(priorNotified.peakSeverity ?? priorNotified.severity),
	})
})

/**
 * Evaluates the telemetry liveness gate when `planAlertLifecycle` requests a `missing_telemetry`
 * hold on an open incident. Either records the durable hold or returns the updated lifecycle plan
 * and synthetic resolve evaluation allowing auto-resolution.
 */
export const applyTelemetryLivenessGate = Effect.fnUntraced(function* (input: {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly groupKey: string
	readonly timestamp: number
	readonly openIncident: AlertIncidentRow
	readonly evaluation: EvaluatedRule
	readonly lifecycle: AlertLifecyclePlan
	readonly lifecycleInput: AlertLifecycleInput
	readonly claim: RuleClaim
	readonly ruleClaims: AlertRuleClaimsApi
}) {
	const {
		row,
		normalized,
		groupKey,
		timestamp,
		openIncident,
		evaluation,
		lifecycle,
		lifecycleInput,
		claim,
		ruleClaims,
	} = input
	const {
		livenessServicesForIncident,
		livenessWindowMinutes,
		telemetryStillFlowing,
		decideLivenessGate,
		recordHold,
	} = ruleClaims

	const initialHeldForMs =
		openIncident.heldSince == null ? 0 : Num.subtract(timestamp, openIncident.heldSince)
	const liveness = yield* telemetryStillFlowing(
		row.orgId,
		normalized,
		openIncident.firstTriggeredAt,
		timestamp,
		livenessServicesForIncident(normalized, groupKey),
	)
	const gate = decideLivenessGate(openIncident, liveness, livenessWindowMinutes(normalized), timestamp)
	if (gate.kind === "hold") {
		yield* recordHold(openIncident, gate, liveness, timestamp, claim)
		return {
			lifecycle,
			resolveEvaluation: evaluation,
			heldForMs: initialHeldForMs,
		}
	}

	const resolveEvaluation =
		evaluation.skipReason === "no_data"
			? makeSyntheticResolveEvaluation(
					normalized,
					gate.reason ?? "Auto-resolved: no data for this group while telemetry kept flowing",
				)
			: gate.reason === null
				? evaluation
				: { ...evaluation, reason: gate.reason }
	const nextLifecycle = yield* planAlertLifecycle({
		...lifecycleInput,
		allowNoDataResolution: true,
	})
	return {
		lifecycle: nextLifecycle,
		resolveEvaluation,
		heldForMs: gate.heldForMs,
	}
})
