import { formatWarehouseDateTime, snapAlertWindowEndMs } from "@maple/query-engine"
import {
	type AlertPersistenceError,
	type AlertValidationError,
	type OrgId,
	type QueryEngineTimeoutError,
	type QueryEngineValidationError,
	UNGROUPED_GROUP_KEY,
	type WarehouseQueryPathError,
} from "@maple/domain/http"
import { Number as Num, Array as Arr, Effect, Option } from "effect"
import type { GroupedAlertObservation } from "@maple/query-engine/runtime"
import type { QueryEngineServiceApi } from "@maple/backend-core/warehouse/QueryEngineService"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { UptimeAlertSourceApi } from "@maple/backend-alerting/uptime/UptimeAlertSource"
import type { SloAlertSourceApi } from "@maple/backend-alerting/slos/SloAlertSource"
import type { AuditTrailServiceApi } from "@maple/backend-core/audit-trail/AuditTrailService"
import { auditCountReason } from "@maple/backend-alerting/audit-detection-rule"
import type { CostBudgetSourceApi } from "./cost-budget-port"
import { evaluateCostBudget } from "./cost-budget-rule"
import {
	SLO_BUDGET_GROUP_LABEL,
	evaluateSloBudget,
	evaluateSloBurn,
	sloBurnTierThresholds,
} from "@maple/backend-alerting/slos/slo-alert-rule"
import { SLO_BUDGET_GROUP_KEY } from "@maple/domain/slo"
import type { AnomalyAlertSourceApi } from "./anomaly/AnomalyAlertSource"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import {
	planEvaluateSource,
	toStorageGroupKey,
	type NormalizedRule,
	type StoredAlertRuleRow,
} from "./AlertRuleModel"
import { batchLogCounts, type LogCountRead } from "./alert-log-counts"
import {
	applyEvaluationLogic,
	EMPTY_OBSERVATION,
	type EvaluatedRule,
	isolate,
	sloRuleIsStale,
} from "./alert-service-shared"

/**
 * Evaluates a normalized alert rule against its backing signal source (uptime, anomaly, SLO burn
 * rate, cost budget, audit trail, or compiled ClickHouse query plan) and returns storage-keyed
 * per-group evaluations.
 */
export const makeAlertRuleEvaluator = (options: {
	readonly runtime: AlertRuntimeApi
	readonly uptimeAlerts: UptimeAlertSourceApi
	readonly anomalyAlerts: AnomalyAlertSourceApi
	readonly sloAlerts: SloAlertSourceApi
	readonly costBudgets: CostBudgetSourceApi
	readonly auditTrail: AuditTrailServiceApi
	readonly queryEngine: QueryEngineServiceApi
}) => {
	const { runtime, uptimeAlerts, anomalyAlerts, sloAlerts, costBudgets, auditTrail, queryEngine } = options
	const now = runtime.now

	/**
	 * Evaluate the alert rule and return one outcome per group.
	 *
	 * This is the single boundary between the query engine's group-key
	 * vocabulary and storage's. The engine emits a generic `"all"` for an
	 * ungrouped result; every returned `groupKey` here is already in storage
	 * vocabulary — `UNGROUPED_GROUP_KEY` for an ungrouped plan, a real group
	 * name otherwise — so no caller re-derives it. For grouped rules every
	 * distinct value (or composite value, when multiple dimensions are
	 * picked) becomes its own entry, processed and dedup'd independently
	 * downstream.
	 */
	const evaluateRule = Effect.fn("AlertsService.evaluateRule")(function* (
		orgId: OrgId,
		rule: NormalizedRule,
		windowEndMs?: number,
		logCount?: LogCountRead,
	): Effect.fn.Return<
		ReadonlyArray<{ evaluation: EvaluatedRule; groupKey: string }>,
		| AlertValidationError
		| AlertPersistenceError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	> {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": rule.id })
		// Maple AI Alerts is driven by the scorer's reports, never the alert scheduler.
		if (rule.signalType === "smart_alert") return []
		// An uptime rule observes its monitor, never the warehouse: 1 while down, 0 otherwise,
		// and its certificate as a group of its own (0.5 inside the expiry window). A probe with
		// no recent check has no data, so it skips and shows as a blind spot instead of reading
		// healthy. A monitor that is gone observes nothing.
		if (rule.signalType === "uptime") {
			const observedAt = yield* now
			const observations = yield* uptimeAlerts
				.observe(orgId, rule.id, observedAt)
				.pipe(Effect.mapError(makePersistenceError))
			return Arr.map(observations, (observed) => {
				const reason = observed.detail ?? "The check is passing"
				const evaluation = applyEvaluationLogic(
					rule,
					observed.stale
						? EMPTY_OBSERVATION
						: { value: observed.value, sampleCount: 1, hasData: true },
					reason,
				)
				return {
					evaluation: {
						...(observed.stale ? { ...evaluation, reason } : evaluation),
						...Option.match(Option.fromUndefinedOr(observed.groupLabel), {
							onNone: () => undefined,
							onSome: (groupLabel) => ({ groupLabel }),
						}),
					},
					groupKey: observed.groupKey,
				}
			})
		}
		// An anomaly rule observes the detector's open incidents: one group per anomaly
		// incident, valued by severity (0 once it ended), never the warehouse.
		if (rule.signalType === "anomaly") {
			const observations = yield* anomalyAlerts.observe(orgId, rule.id)
			// A healthy heartbeat on the rule's ungrouped key, so an idle rule still records that it
			// ran. Value 0 sits below every tier (1 and 2), so it can never open an incident.
			const heartbeat = {
				evaluation: applyEvaluationLogic(
					rule,
					{ value: 0, sampleCount: 1, hasData: true },
					"No open anomaly",
				),
				groupKey: UNGROUPED_GROUP_KEY,
			}
			return Arr.append(
				Arr.map(observations, (observed) => ({
					evaluation: {
						...applyEvaluationLogic(
							rule,
							{ value: observed.value, sampleCount: 1, hasData: true },
							observed.detail,
						),
						anomaly: observed,
					},
					groupKey: observed.groupKey,
				})),
				heartbeat,
			)
		}
		// Snapped, not raw `now`: excludes the still-filling current minute and
		// lets rules over the same signal share bucket reads within a tick. See
		// `snapAlertWindowEndMs`. A scheduler tick passes its own.
		const endMs =
			windowEndMs === undefined ? yield* now.pipe(Effect.map(snapAlertWindowEndMs)) : windowEndMs
		// An SLO's rule judges each tier on its own pair of burn windows. An SLO that is
		// gone observes nothing.
		if (rule.signalType === "slo_burn_rate") {
			const observation = yield* sloAlerts
				.observe(orgId, rule.id, endMs)
				.pipe(
					Effect.catchTag("@maple/http/errors/SloPersistenceError", (error) =>
						Effect.fail(makePersistenceError(error)),
					),
				)
			// A rule saved before the tiers changed still stores the old factors, which incidents show.
			if (Option.isSome(observation) && sloRuleIsStale(rule, observation.value.targetPercent)) {
				yield* sloAlerts.resyncRule(orgId, rule.id, observation.value.targetPercent).pipe(
					isolate("An SLO rule's stored thresholds could not be resynced", {
						ruleId: rule.id,
					}),
				)
			}
			return Option.match(observation, {
				onNone: () => [],
				// Its burn, and its budget as a group of its own: a spent budget outlasts any burn.
				onSome: (observed): ReadonlyArray<{ evaluation: EvaluatedRule; groupKey: string }> => [
					{
						evaluation: {
							...evaluateSloBurn(observed),
							tierThresholds: sloBurnTierThresholds(observed),
						},
						groupKey: UNGROUPED_GROUP_KEY,
					},
					{
						evaluation: {
							...evaluateSloBudget(observed),
							groupLabel: SLO_BUDGET_GROUP_LABEL,
							// The budget group observes the share of the budget used: all of it is the line.
							tierThresholds: { warning: 1, critical: 1 },
						},
						groupKey: SLO_BUDGET_GROUP_KEY,
					},
				],
			})
		}
		// A cost budget measures its period to date, each tier on spend so far or on the
		// forecast. No cost yet reads as zero spent: healthy, not missing data.
		if (rule.signalType === "cost_budget") {
			const budget = rule.costBudget
			if (budget === null) return []
			const [standing] = yield* costBudgets
				.progress(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), [budget], endMs)
				.pipe(
					Effect.catchTag("@maple/http/errors/CloudCostPersistenceError", (error) =>
						Effect.fail(makePersistenceError(error)),
					),
				)
			return standing === undefined
				? []
				: [
						{
							evaluation: evaluateCostBudget(budget, rule.thresholds, standing[1]),
							groupKey: UNGROUPED_GROUP_KEY,
						},
					]
		}
		const startMs = Num.subtract(endMs, Num.multiply(rule.windowMinutes, 60_000))
		// An audit detection counts the events that arrived in its window. The count is a
		// fact even at zero, so an empty window reads healthy and not as missing data.
		if (rule.signalType === "audit") {
			// Not before the detection's floor: a new one, or one that now counts more than it
			// did, must not fire on what was already there.
			const count = yield* auditTrail
				.count(orgId, rule.auditFilters, {
					startMs: Num.ReducerMax.combine(startMs, rule.auditCountFrom ?? 0),
					endMs,
				})
				.pipe(Effect.mapError(makePersistenceError))
			return [
				{
					evaluation: applyEvaluationLogic(
						rule,
						{ value: count, sampleCount: count, hasData: true },
						auditCountReason(count, rule.windowMinutes),
					),
					groupKey: UNGROUPED_GROUP_KEY,
				},
			]
		}
		const plan = rule.compiledPlan
		const source = yield* planEvaluateSource(plan, rule)
		const counts = logCount === undefined ? undefined : yield* logCount
		const observations: ReadonlyArray<GroupedAlertObservation> =
			counts !== undefined
				? counts
				: yield* queryEngine.evaluate(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
						startTime: formatWarehouseDateTime(startMs),
						endTime: formatWarehouseDateTime(endMs),
						source,
						reducer: plan.reducer,
						sampleCountStrategy: plan.sampleCountStrategy,
					})

		return Arr.map(observations, (obs) => ({
			evaluation: applyEvaluationLogic(rule, obs),
			groupKey: toStorageGroupKey(plan, obs.groupKey),
		}))
	})

	return {
		evaluateRule,
		prepareLogCounts: (rows: ReadonlyArray<StoredAlertRuleRow>, endMs: number) =>
			batchLogCounts(rows, endMs, queryEngine),
	} as const
}

export type AlertRuleEvaluator = ReturnType<typeof makeAlertRuleEvaluator>
