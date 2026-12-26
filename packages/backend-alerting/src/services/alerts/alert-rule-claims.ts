import { type OrgId, UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import {
	AlertIncidents,
	type AlertIncidentRow,
	AlertRuleClaims,
	AlertRules,
	type AlertRuleStateRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import {
	Number as Num,
	Array as Arr,
	Chunk,
	Effect,
	Exit,
	HashMap,
	Metric,
	Ref,
	Schema,
	String as Str,
} from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import { SLO_LIVENESS_WINDOW_MINUTES } from "@maple/domain/slo"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { NormalizedRule } from "./AlertRuleModel"
import { holdCeilingMs, type LivenessVerdict, probeLiveness } from "./telemetry-liveness"
import {
	AlertRuleClaimLostError,
	describeHold,
	emptyRuleStateBuffer,
	encodeJson,
	isServiceGroupBy,
	type LivenessGateDecision,
	type RuleClaim,
	type RuleStateWrites,
} from "./alert-service-shared"

const FenceResultRow = Schema.Struct({ fenced: Schema.Number })

/**
 * Claim-fenced Postgres writes, buffered rule-state flushing, and telemetry-liveness hold gating
 * shared across rule evaluation, lifecycle processing, and orphan incident resolution.
 */
export const makeAlertRuleClaims = (options: {
	readonly database: DatabaseApi
	readonly warehouse: WarehouseQueryServiceApi
}) => {
	const { database, warehouse } = options
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	/**
	 * Run `write` only while `claim` still owns the rule. The claim row is
	 * locked FOR SHARE and re-read in the same transaction as the write, so a
	 * later tick's re-claim (an update of that row) waits for this commit, and
	 * a write after a re-claim rolls back with `AlertRuleClaimLostError`.
	 * Shared, so one tick's writes for different groups of a rule run at once.
	 * Keep `write` short: it holds the claim row lock. `null` writes unfenced,
	 * for callers that hold no claim.
	 */
	const writeUnderClaim = <A, E, R>(
		claim: RuleClaim | null,
		write: (db: MapleDb) => Effect.Effect<A, E, R>,
	) =>
		dbExecute((db) =>
			claim === null
				? write(db)
				: db.transaction(
						Effect.gen(function* () {
							const current = yield* db.run(
								PG.from(AlertRuleClaims)
									.select("lastScheduledAt")
									.where(($) => [$.ruleId.eq(claim.ruleId)])
									.forShare(),
							)
							const currentClaimAt = current[0]?.lastScheduledAt ?? null
							if (currentClaimAt !== claim.claimedAt) {
								return yield* new AlertRuleClaimLostError({
									message: "Alert rule was re-claimed by a later scheduler tick",
									ruleId: claim.ruleId,
									claimedAt: claim.claimedAt,
									currentClaimAt,
								})
							}
							// The claim alone does not cover an edit: a tick holding a
							// snapshot from before it can claim the rule afresh. Locked so
							// an edit waits for this write rather than slipping past it.
							const rule = yield* db.run(
								PG.from(AlertRules)
									.select("updatedAt")
									.where(($) => [$.id.eq(claim.ruleId)])
									.forShare(),
							)
							if (rule[0]?.updatedAt !== claim.ruleUpdatedAt) {
								return yield* new AlertRuleClaimLostError({
									message: "Alert rule was edited after this tick loaded it",
									ruleId: claim.ruleId,
									claimedAt: claim.claimedAt,
									currentClaimAt,
								})
							}
							return yield* write(db)
						}),
					),
		)

	/**
	 * `writeUnderClaim` for the state upsert, in one statement instead of five round
	 * trips. FOR SHARE on the claim, then the rule (the edit path's lock order), makes
	 * a re-claim or an edit wait for this write, and a write after one finds no fence
	 * row and changes nothing. Non-finite `lastValue`s travel as null in the JSON.
	 */
	const upsertStatesUnderClaim = Effect.fnUntraced(function* (
		claim: RuleClaim,
		rows: ReadonlyArray<AlertRuleStateRow>,
	) {
		const payload = yield* encodeJson(
			Arr.map(rows, (row) => ({
				org_id: row.orgId,
				rule_id: row.ruleId,
				group_key: row.groupKey,
				consecutive_breaches: row.consecutiveBreaches,
				consecutive_healthy: row.consecutiveHealthy,
				history_json: row.historyJson,
				last_status: row.lastStatus,
				last_value: row.lastValue,
				last_sample_count: row.lastSampleCount,
				last_evaluated_at:
					row.lastEvaluatedAt === null ? null : msToSqlTimestamp(row.lastEvaluatedAt),
				last_reported_at: row.lastReportedAt === null ? null : msToSqlTimestamp(row.lastReportedAt),
				last_error: row.lastError,
				last_error_kind: row.lastErrorKind,
				updated_at: msToSqlTimestamp(row.updatedAt),
			})),
		).pipe(Effect.mapError(makePersistenceError))
		const result = yield* dbExecute((db) =>
			db.query(
				Orm.sql`
				with claim as (
					select 1 from alert_rule_claims
					where rule_id = ${claim.ruleId}
						and last_scheduled_at = ${msToSqlTimestamp(claim.claimedAt)}::timestamptz
					for share
				), rule as (
					select 1 from alert_rules
					where id = ${claim.ruleId}
						and updated_at = ${msToSqlTimestamp(claim.ruleUpdatedAt)}::timestamptz
						and exists (select 1 from claim)
					for share
				), written as (
					insert into alert_rule_states (
						org_id, rule_id, group_key, consecutive_breaches, consecutive_healthy, history_json,
						last_status, last_value, last_sample_count, last_evaluated_at, last_reported_at,
						last_error, last_error_kind, updated_at
					)
					select
						r.org_id, r.rule_id, r.group_key, r.consecutive_breaches, r.consecutive_healthy,
						r.history_json, r.last_status, r.last_value,
						r.last_sample_count, r.last_evaluated_at, r.last_reported_at, r.last_error,
						r.last_error_kind, r.updated_at
					from jsonb_to_recordset(${payload}::jsonb) as r(
						org_id text, rule_id text, group_key text, consecutive_breaches int4,
						consecutive_healthy int4, history_json jsonb, last_status text, last_value float8,
						last_sample_count int4, last_evaluated_at timestamptz, last_reported_at timestamptz,
						last_error text, last_error_kind text, updated_at timestamptz
					)
					where exists (select 1 from rule)
					on conflict (org_id, rule_id, group_key) do update set
						consecutive_breaches = excluded.consecutive_breaches,
						consecutive_healthy = excluded.consecutive_healthy,
						history_json = excluded.history_json,
						last_status = excluded.last_status,
						last_value = excluded.last_value,
						last_sample_count = excluded.last_sample_count,
						last_evaluated_at = excluded.last_evaluated_at,
						last_reported_at = greatest(excluded.last_reported_at, alert_rule_states.last_reported_at),
						last_error = excluded.last_error,
						last_error_kind = excluded.last_error_kind,
						updated_at = excluded.updated_at
					returning 1
				)
				select (select count(*) from rule)::int as fenced`,
				FenceResultRow,
			),
		)
		if ((result[0]?.fenced ?? 0) > 0) return
		// Lost. Only this path pays the read that says to whom.
		const current = yield* dbExecute((db) =>
			db.run(
				PG.from(AlertRuleClaims)
					.select("lastScheduledAt")
					.where(($) => [$.ruleId.eq(claim.ruleId)]),
			),
		)
		const currentClaimAt = current[0]?.lastScheduledAt ?? null
		return yield* new AlertRuleClaimLostError({
			message:
				currentClaimAt === claim.claimedAt
					? "Alert rule was edited after this tick loaded it"
					: "Alert rule was re-claimed by a later scheduler tick",
			ruleId: claim.ruleId,
			claimedAt: claim.claimedAt,
			currentClaimAt,
		})
	})

	/**
	 * Write a rule's buffered state rows in one claim-fenced statement.
	 * Per-group transactions ran back to back and took ~950 ms each at peak,
	 * so a 30-group rule kept the tick open ~30 s past its deadline.
	 */
	const flushRuleStates = Effect.fnUntraced(function* (
		claim: RuleClaim,
		writes: RuleStateWrites,
		pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
	) {
		const buffer = yield* Ref.getAndSet(writes, emptyRuleStateBuffer)
		const rows = Arr.fromIterable(HashMap.values(buffer.rows))
		// Most rules have nothing to write; only a write gets a span.
		if (Arr.isReadonlyArrayEmpty(rows)) return
		yield* upsertStatesUnderClaim(claim, rows).pipe(
			// One write now carries every deferred group, so a transient failure
			// would drop the whole rule's progress. The upsert is idempotent and
			// re-fenced, so retry once; a lost claim or an edit stays final.
			Effect.retry({
				times: 1,
				while: (error) => !Schema.is(AlertRuleClaimLostError)(error),
			}),
			Effect.withSpan("AlertsService.flushRuleStates", {
				attributes: { "maple.alerting.state_rows": rows.length },
			}),
		)
		// Only now do the checks count: a failed flush must not report
		// evaluations whose state never reached Postgres.
		yield* Ref.update(pendingChecks, Chunk.appendAll(buffer.checks))
	})

	// Flushes after the groups even when one fails, so a later group's error
	// cannot discard the evaluations that already completed.
	const withRuleStateFlush =
		(claim: RuleClaim, writes: RuleStateWrites, pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>) =>
		<A, E, R>(groups: Effect.Effect<A, E, R>) =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(groups)
				const flush = flushRuleStates(claim, writes, pendingChecks)
				yield* Exit.isSuccess(exit)
					? flush
					: flush.pipe(
							Effect.ignore({
								log: "Warn",
								message: "Failed to flush alert rule states after a failed group",
							}),
						)
				return yield* exit
			})

	/**
	 * The scope a query rule carries in its query, since its own service fields are empty. Trace
	 * queries only: the per-service probe counts spans, so it cannot vouch for logs or metrics.
	 * It takes exact environments, so any other environment filter keeps the organisation check.
	 */
	const queryScopeOf = (
		rule: NormalizedRule,
	): {
		readonly services: ReadonlyArray<string>
		readonly environments: ReadonlyArray<string>
		readonly isPerService: boolean
	} => {
		const noScope = { services: [], environments: [], isPerService: false }
		const query = rule.compiledPlan.query
		if (rule.signalType !== "builder_query" || query?.kind !== "timeseries" || query.source !== "traces")
			return noScope
		const {
			serviceName,
			environments = [],
			excludedEnvironments = [],
			resourceAttributeFilters = [],
			matchModes,
		} = query.filters ?? {}
		if (
			matchModes?.deploymentEnv === "contains" ||
			excludedEnvironments.length > 0 ||
			Arr.some(resourceAttributeFilters, ({ key }) => Str.startsWith("deployment.environment")(key))
		)
			return noScope
		return {
			services:
				serviceName === undefined || matchModes?.serviceName === "contains" ? [] : [serviceName],
			environments,
			isPerService: query.groupBy?.length === 1 && query.groupBy[0] === "service",
		}
	}

	/**
	 * Services a rule's telemetry-liveness probe should cover. An empty list
	 * means the rule is org-wide, and the probe falls back to the org pulse.
	 */
	const livenessServicesFor = (rule: NormalizedRule): ReadonlyArray<string> =>
		rule.serviceNames.length > 0
			? rule.serviceNames
			: rule.serviceName != null
				? [rule.serviceName]
				: queryScopeOf(rule).services

	/**
	 * The services an incident's silence has to be checked against. A rule
	 * grouped by service names the service in the group key, so a quiet
	 * group is probed on its own rather than against the rule's whole scope
	 * — otherwise one loud sibling service would satisfy the probe for a
	 * group that went dark.
	 */
	const livenessServicesForIncident = (
		rule: NormalizedRule,
		groupKey: string | null,
	): ReadonlyArray<string> =>
		groupKey != null &&
		groupKey !== UNGROUPED_GROUP_KEY &&
		// Service-grouped rules and multi-service rules both key incidents by
		// service name; in either case the quiet service is probed alone, so
		// a loud sibling cannot vouch for it.
		(isServiceGroupBy(rule.groupBy) ||
			rule.serviceNames.includes(groupKey) ||
			queryScopeOf(rule).isPerService)
			? [groupKey]
			: livenessServicesFor(rule)

	// An SLO rule's window is its longest burn window (a day): a service that died two hours ago
	// still looks alive over it. What went quiet is its short windows, so those are probed.
	const livenessWindowMinutes = (rule: NormalizedRule): number =>
		rule.signalType === "slo_burn_rate" ? SLO_LIVENESS_WINDOW_MINUTES : rule.windowMinutes

	const telemetryStillFlowing = Effect.fn("AlertsService.telemetryStillFlowing")(function* (
		orgId: OrgId,
		normalized: NormalizedRule,
		incidentOpenedAtMs: number,
		timestamp: number,
		serviceNames: ReadonlyArray<string> = livenessServicesFor(normalized),
	) {
		yield* Effect.annotateCurrentSpan("orgId", orgId)
		const windowMs = Num.multiply(Num.ReducerMax.combine(livenessWindowMinutes(normalized), 1), 60_000)
		const dayMs = Num.multiply(Num.multiply(24, 60), 60_000)
		return yield* probeLiveness({
			warehouse,
			tenant: systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
			serviceNames,
			environments:
				normalized.environments.length > 0
					? normalized.environments
					: queryScopeOf(normalized).environments,
			windowStartMs: Num.subtract(timestamp, windowMs),
			windowEndMs: timestamp,
			baselineStartMs: Num.subtract(incidentOpenedAtMs, windowMs),
			baselineEndMs: incidentOpenedAtMs,
			// Yesterday, same clock time: the traffic this hour normally has.
			// The onset window above is only the fallback for a service that
			// did not exist a day ago.
			priorDayBaselineStartMs: Num.subtract(Num.subtract(timestamp, dayMs), windowMs),
			priorDayBaselineEndMs: Num.subtract(timestamp, dayMs),
		})
	})

	/**
	 * The one decision both resolve paths make when a breach stops showing
	 * up: believe the absence and resolve, or hold the incident open because
	 * the telemetry it needs may have stopped too.
	 *
	 * A hold is a sub-state of `open` (`holdReason` + `heldSince` on the
	 * row), bounded by `holdCeilingMs` per reason: past the ceiling the
	 * absence is believed anyway, with a resolve reason that says so. The
	 * clock starts at the first held tick and survives reason changes, so a
	 * probe flipping between `volume_collapsed` and `no_data` cannot reset it.
	 *
	 * Never decides on a stale hold: an incident that re-breached since it
	 * was last held arrives here with the hold already cleared by the
	 * breach path, so `heldSince` always dates the current quiet spell.
	 */
	const decideLivenessGate = (
		incident: Pick<AlertIncidentRow, "holdReason" | "heldSince">,
		liveness: LivenessVerdict,
		windowMinutes: number,
		timestamp: number,
	): LivenessGateDecision => {
		if (liveness.dataFlowing) {
			return {
				kind: "resolve",
				reason:
					incident.holdReason === null
						? null
						: "Auto-resolved: telemetry resumed and the breach did not",
				heldForMs: incident.heldSince === null ? 0 : Num.subtract(timestamp, incident.heldSince),
			}
		}
		const reason = liveness.reason
		if (reason === "ok" || reason === "no_baseline") {
			// `dataFlowing` false only pairs with a hold reason; the exhaustive
			// switch in `holdCeilingMs` keeps the type honest here.
			return { kind: "resolve", reason: null, heldForMs: 0 }
		}
		const heldSinceMs = incident.heldSince === null ? timestamp : incident.heldSince
		const ceiling = holdCeilingMs(reason, windowMinutes)
		if (ceiling !== null && Num.subtract(timestamp, heldSinceMs) >= ceiling) {
			return {
				kind: "resolve",
				reason: `Auto-resolved: no breach observed for ${Num.round(Num.divideUnsafe(Num.subtract(timestamp, heldSinceMs), 60_000), 0)} minutes while telemetry was ${describeHold(reason)}`,
				heldForMs: Num.subtract(timestamp, heldSinceMs),
			}
		}
		return { kind: "hold", reason, heldSinceMs, ceilingMs: ceiling }
	}

	/**
	 * A routed group's episode with no data this tick: the same liveness gate as an incident,
	 * with no hold clock (an episode has none), so it ends once its telemetry is seen flowing
	 * and stays open for as long as that telemetry is gone too.
	 */
	const signalEpisodeQuietEnded = Effect.fn("AlertsService.signalEpisodeQuietEnded")(function* (
		orgId: OrgId,
		normalized: NormalizedRule,
		groupKey: string,
		signalSince: number,
		timestamp: number,
	) {
		const liveness = yield* telemetryStillFlowing(
			orgId,
			normalized,
			signalSince,
			timestamp,
			livenessServicesForIncident(normalized, groupKey),
		)
		const gate = decideLivenessGate(
			{ holdReason: null, heldSince: null },
			liveness,
			livenessWindowMinutes(normalized),
			timestamp,
		)
		yield* Effect.annotateCurrentSpan("maple.alert_flow.quiet_episode", gate.kind)
		return gate.kind === "resolve"
	})

	/**
	 * Persist a hold on an open incident. Idempotent: an incident already held
	 * for the same reason writes nothing, so a long hold stays quiet on the
	 * Electric shape; a reason change updates the reason but keeps the clock.
	 */
	const recordHold = Effect.fn("AlertsService.recordHold")(function* (
		incident: AlertIncidentRow,
		decision: Extract<LivenessGateDecision, { kind: "hold" }>,
		liveness: LivenessVerdict,
		timestamp: number,
		claim: RuleClaim | null,
	) {
		yield* Effect.annotateCurrentSpan({
			"maple.alert.incident_id": incident.id,
			"maple.alert.hold_reason": decision.reason,
		})
		if (incident.holdReason === null) {
			yield* Effect.logInfo("Incident held: breach absent but telemetry not provably flowing").pipe(
				Effect.annotateLogs({
					orgId: incident.orgId,
					ruleId: incident.ruleId,
					incidentId: incident.id,
					groupKey: incident.groupKey,
					holdReason: decision.reason,
					holdCeilingMinutes:
						decision.ceilingMs === null ? null : Num.divideUnsafe(decision.ceilingMs, 60_000),
					observedCount: liveness.observedCount,
					baselineCount: liveness.baselineCount,
				}),
			)
			yield* Metric.update(AlertingMetrics.incidentsHeldTotal, 1)
		}
		if (incident.holdReason === decision.reason) return
		yield* writeUnderClaim(claim, (db) =>
			db.run(
				PG.update(AlertIncidents)
					.set({
						holdReason: decision.reason,
						heldSince: incident.heldSince ?? decision.heldSinceMs,
						updatedAt: timestamp,
					})
					.where(($) => [$.id.eq(incident.id), $.status.eq("open")]),
			),
		)
	})

	return {
		writeUnderClaim,
		withRuleStateFlush,
		livenessServicesForIncident,
		livenessWindowMinutes,
		telemetryStillFlowing,
		decideLivenessGate,
		signalEpisodeQuietEnded,
		recordHold,
	} as const
}

export type AlertRuleClaimsApi = ReturnType<typeof makeAlertRuleClaims>
