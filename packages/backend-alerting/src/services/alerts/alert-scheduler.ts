import {
	alertQueryLimits,
	alertRuleIntervalMinutes,
	isAlertRuleDue,
	nextSlowerAlertInterval,
	snapAlertWindowEndMs,
} from "@maple/query-engine"
import {
	type AlertEvaluationErrorKind,
	type AlertRuleId,
	type OrgId,
	QueryEngineTimeoutError,
	UNGROUPED_GROUP_KEY,
	WarehouseUpstreamError,
} from "@maple/domain/http"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, AlertRuleClaims, AlertRules, AlertRuleStates } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { SILENT_GROUP_RESOLVE_DETAIL } from "@maple/backend-notifications/delivery/resolution-notes"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Chunk,
	Duration,
	Effect,
	Exit,
	Fiber,
	HashMap,
	HashSet,
	Match,
	Metric,
	Option,
	Order,
	Ref,
	Result,
	Schema,
	Stream,
	String as Str,
} from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { forkRequestScoped } from "@maple/backend-platform/fork-request-scoped"
import { closeLastPeriod } from "@maple/backend-alerting/cost-budget-rule"
import type { MaybeEnqueueTriageInput } from "@maple/backend-errors/ai-triage-enqueue"
import type { OrgClickHouseRuntimeConfigApi } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import type { MobilePushServiceApi } from "@maple/backend-notifications/push/MobilePushService"
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/backend-alerting/uptime/UptimeAlertSource"
import {
	evaluationErrorKind,
	evaluationErrorMessage,
	hasUpstreamStatus,
	isQueryLimitFailure,
	isWarehouseQuotaExceeded,
	SLOWDOWN_AFTER_LIMIT_FAILURES,
} from "./alert-evaluation-errors"
import { closeSignalEpisode, wakeFlowRunsAfterCommit } from "./alert-flow-routing"
import { makeEarlyDeliveryWakes } from "./alert-delivery-wakes"
import { planAbsentGroups, type AbsentGroupPlan } from "./absent-groups"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { makeIncidentPushBudget } from "./alert-push-budget"
import {
	alertQueryPhaseKey,
	alertSchedulerLaneOf,
	isGroupedPlan,
	perServiceRules,
	selectStoredAlertRules,
	tracksAbsentGroups,
	type AlertSchedulerLane,
	type NormalizedRule,
	type StoredAlertRuleRow,
} from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertEvaluationProcessor } from "./alert-evaluation-processor"
import type { AlertIncidentResolution, AlertRulePersistenceApi } from "./alert-incident-resolution"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { AlertRuleEvaluator } from "./alert-rule-evaluator"
import type { LogCountRead } from "./alert-log-counts"
import type { AlertSchedulerPrefetch } from "./alert-scheduler-prefetch"
import {
	AlertRuleClaimLostError,
	applyEvaluationLogic,
	EMPTY_OBSERVATION,
	emptyRuleStateBuffer,
	interleaveAlertRulesByOrg,
	isolate,
	STATE_HEARTBEAT_MS,
	toIngestDateTime64,
	type EvaluatedRule,
	type RuleStateWrites,
} from "./alert-service-shared"

const NO_ABSENT_GROUPS: AbsentGroupPlan = { check: [], forget: [], deferred: [], expired: [] }

// Storm fuse: cap issue-hub upserts per scheduler tick so a pathological
// group-by rule opening hundreds of incidents can't stall the per-minute tick.
const ISSUE_UPSERTS_PER_TICK = 50

const SCHEDULER_LOCK_TTL_MS = 30_000

// Groups of one rule processed at once. Each group holds at most one connection, and
// the lane's pool (MAX_CONNECTIONS, 5) queues the rest, so rules and groups share it.
const GROUP_CONCURRENCY = 4

/**
 * The failure a rule's group batch raises, if any. A lost claim wins over any other
 * failure: the rule's state belongs to the new owner, so no error may be recorded on it.
 */
export const batchFailure = <E>(
	exits: ReadonlyArray<Exit.Exit<void, E>>,
): Option.Option<Exit.Exit<void, E>> =>
	Option.orElse(
		Arr.findFirst(exits, (exit) =>
			Option.exists(Exit.findErrorOption(exit), Schema.is(AlertRuleClaimLostError)),
		),
		() => Arr.findFirst(exits, Exit.isFailure),
	)

// The tick deadline sits this far below SCHEDULER_LOCK_TTL_MS, leaving room
// for processEvaluation's Postgres writes after the last warehouse call.
const SCHEDULER_LOCK_MARGIN_MS = 5_000

// Rules claimed per round trip. A chunk's locks are all dated from its
// claim and its rules queue for the 5 lanes, so a larger chunk means older
// locks by the time the last rule starts. The tick deadline bounds that
// age below SCHEDULER_LOCK_TTL_MS; a larger chunk only defers more rules.
const RULE_CLAIM_CHUNK_SIZE = 25

// Time kept clear at the end of a tick for evaluations started late in its
// spread: the last rule starts at least this long before the deadline.
const SCHEDULER_SPREAD_TAIL_MS = 10_000

const longQueryEvalMs = (row: StoredAlertRuleRow) =>
	Num.sum(Num.multiply(alertQueryLimits(alertRuleIntervalMinutes(row)).timeSeconds, 1000), 10_000)

/** A warehouse outage (5xx or unreachable), not a fault of the rule being evaluated. */
const warehouseOutageOf = (error: unknown): Option.Option<WarehouseUpstreamError> =>
	Schema.is(WarehouseUpstreamError)(error) &&
	(error.upstreamStatus === undefined || error.upstreamStatus >= 500)
		? Option.some(error)
		: Option.none()

// Least recently claimed first (never claimed sorts first), so the rules a tick
// deferred lead the next one instead of staying in the tail. The sort is stable.
const orderAlertRulesByLastClaim = <T extends { readonly id: string }>(
	rows: ReadonlyArray<T>,
	lastClaimedAt: ReadonlyMap<string, number>,
): ReadonlyArray<T> =>
	Arr.sort(
		rows,
		Order.mapInput(Order.Number, (row: T) => lastClaimedAt.get(row.id) ?? 0),
	)

const recordEvaluationStatus = (evaluation: EvaluatedRule) =>
	Match.value(evaluation.status).pipe(
		Match.when("breached", () => Metric.update(AlertingMetrics.rulesBreachedTotal, 1)),
		Match.when("healthy", () => Metric.update(AlertingMetrics.rulesHealthyTotal, 1)),
		Match.when("skipped", () => Metric.update(AlertingMetrics.rulesSkippedTotal, 1)),
		Match.exhaustive,
	)

/**
 * Orchestrates scheduled alert rule evaluation per lane: selects due rules, claims them in chunks
 * on a spread-paced rolling pool, enforces per-org warehouse circuit breaking and query-limit
 * slowdowns, runs end-of-tick housekeeping/digests/disabled-rule sweeps, and forks `alert_checks`
 * audit ingest.
 */
export const makeAlertScheduler = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly workerId: string
	readonly orgChSettings: Pick<OrgClickHouseRuntimeConfigApi, "primeRuntimeConfigs">
	readonly mobilePush: MobilePushServiceApi
	readonly rulePersistence: AlertRulePersistenceApi
	readonly ruleClaims: AlertRuleClaimsApi
	readonly evaluator: AlertRuleEvaluator
	readonly evaluationProcessor: AlertEvaluationProcessor
	readonly incidentResolution: AlertIncidentResolution
	readonly schedulerPrefetch: AlertSchedulerPrefetch
}) => {
	const {
		database,
		runtime,
		workerId,
		orgChSettings,
		mobilePush,
		rulePersistence,
		ruleClaims,
		evaluator,
		evaluationProcessor,
		incidentResolution,
		schedulerPrefetch,
	} = options
	const { normalizeRuleRow } = rulePersistence
	const { writeUnderClaim, withRuleStateFlush, signalEpisodeQuietEnded } = ruleClaims
	const { evaluateRule } = evaluator
	const { startPendingTriages, processEvaluation } = evaluationProcessor
	const { resolveDisabledRule, resolveOrphanedGroupIncidents } = incidentResolution
	const {
		claimRuleChunk,
		loadClaims,
		releaseClaims,
		loadTickPrefetch,
		flushRuleStateHousekeeping,
		ingestAlertChecks,
	} = schedulerPrefetch
	const now = runtime.now
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	// Raw SQL rules allowed more than the 1-minute query time limit run in their own
	// lane, so a 25s query holds neither the standard lane's slots nor its 30s claim.
	// Evaluations end by 60s, leaving the writes and tail inside the cron's 110s.
	const SCHEDULER_LANES = {
		standard: {
			concurrency: 5,
			lockTtlMs: SCHEDULER_LOCK_TTL_MS,
			claimChunkSize: RULE_CLAIM_CHUNK_SIZE,
			tickBudgetMs: () => runtime.schedulerTickBudgetMs(),
			evalTimeoutMs: (_row: StoredAlertRuleRow) => runtime.schedulerEvalTimeoutMs(),
			// Starts until the deadline; the deadline cuts a late evaluation short.
			startRoomMs: (_row: StoredAlertRuleRow) => 0,
		},
		long_query: {
			concurrency: 2,
			lockTtlMs: 100_000,
			claimChunkSize: 2,
			tickBudgetMs: () => 60_000,
			evalTimeoutMs: longQueryEvalMs,
			// Starts a rule only with room for its whole time limit, so a slow query is never cut short.
			startRoomMs: longQueryEvalMs,
		},
	} satisfies Record<AlertSchedulerLane, unknown>

	const evaluateScheduledRules = Effect.fn("AlertsService.evaluateScheduledRules")(function* (
		laneName: AlertSchedulerLane,
		// Receives the forked alert_checks ingest; the caller joins it.
		checkIngest: Ref.Ref<Option.Option<Fiber.Fiber<number>>>,
	) {
		const lane = SCHEDULER_LANES[laneName]
		const tickStart = yield* now
		// One window for the whole tick: a rule that starts after the spread crossed a
		// minute must not skip ahead of the rules that started before it.
		const tickWindowEndMs = snapAlertWindowEndMs(tickStart)
		const enabledRows = yield* dbExecute((db) =>
			db.run(
				selectStoredAlertRules()
					// Maple AI Alerts (`smart_alert`) is driven by its scorer reports, never this scheduler.
					.where(($) => [$.enabled.eq(true), $.signalType.neq("smart_alert")])
					.orderBy(["updatedAt", "asc"]),
			),
		)
		if (laneName === "standard") {
			yield* Metric.update(AlertingMetrics.activeRulesGauge, enabledRows.length)
		}
		const rows = Arr.filter(enabledRows, (row) => alertSchedulerLaneOf(row) === laneName)

		// A rule is checked on its interval (a fifth of its window unless picked), not every tick.
		const { lastClaimedAt, limitFailures } = yield* loadClaims(rows)
		const dueSignals = new Set<string>()
		let sharedPhaseRules = 0
		const dueRows = Arr.filter(rows, (row) => {
			const intervalMinutes = alertRuleIntervalMinutes(row)
			const phaseKey = alertQueryPhaseKey(row, intervalMinutes)
			const due = isAlertRuleDue({
				ruleId: row.id,
				phaseKey,
				intervalMinutes,
				updatedAt: row.updatedAt,
				lastClaimedAt: lastClaimedAt.get(row.id),
				windowEndMs: tickWindowEndMs,
			})
			if (due && phaseKey !== undefined) {
				if (dueSignals.has(phaseKey)) sharedPhaseRules = Num.increment(sharedPhaseRules)
				dueSignals.add(phaseKey)
			}
			return due
		})
		yield* Effect.annotateCurrentSpan({
			"maple.alerting.lane": laneName,
			"maple.alerting.rules_enabled": rows.length,
			"maple.alerting.rules_due": dueRows.length,
			"maple.alerting.duplicate_multiminute_queries_due": sharedPhaseRules,
		})

		const prefetch = yield* loadTickPrefetch(dueRows)

		// Warm the org warehouse-config memo for the whole tick in one read,
		// before the per-rule forEach below fans out at concurrency 5.
		//
		// Without this, the fan-out is the worst possible shape for that memo:
		// `interleaveAlertRulesByOrg` deliberately puts consecutive rules on
		// DIFFERENT orgs (for fairness), so the five in-flight fibers miss on
		// five different orgs at once and none of them has written the memo yet
		// when the others look. Measured at 13,989 Postgres resolutions/day at
		// p50 632ms — ~2.4 hours of blocked wall time — against a 94% memo hit
		// rate, i.e. the misses are concurrency, not cache sizing.
		//
		// Best-effort: priming is an optimization, and a failure here must not
		// take down a tick that would otherwise resolve each config on demand.
		yield* orgChSettings
			.primeRuntimeConfigs(Arr.dedupe(Arr.map(dueRows, (row) => row.orgId)))
			.pipe(Effect.ignore({ log: "Warn", message: "Failed to prime alert runtime configs" }))

		// Incremented from fibers running under the concurrent per-rule forEach
		// below, so it must be a Ref rather than a mutable closure variable.
		const evaluationFailureCount = yield* Ref.make(0)
		const warehouseUnavailableSkips = yield* Ref.make(
			HashMap.empty<
				OrgId,
				{
					readonly rules: number
					readonly upstreamStatus: number | undefined
					readonly message: string
				}
			>(),
		)
		// Chunk makes concurrent appends immutable without copying the full buffer.
		const pendingChecks = yield* Ref.make(Chunk.empty<AlertChecksRow>())
		const issueBudget = yield* Ref.make(ISSUE_UPSERTS_PER_TICK)
		const pendingTriages = yield* Ref.make(Chunk.empty<MaybeEnqueueTriageInput>())
		const pushBudget = yield* makeIncidentPushBudget

		// Two housekeeping statements used to run per rule, inside the loop.
		// Both are gated to touch zero rows in steady state (to keep the
		// Electric shape quiet), but a zero-row statement still costs a full
		// dial under `DatabasePgLive` — ~2 dials × every rule × every minute.
		// The rules they need are accumulated here and applied set-based once
		// per tick instead. Refs for the same reason as `evaluationFailureCount`:
		// the forEach below runs at concurrency 5.
		//
		// Deliberately separate lists, because the two statements do not cover
		// the same rules: the self-heal delete is skipped on the multi-service
		// path (which returns early), while the error clear applies to every
		// rule that evaluated cleanly.
		const selfHealTargets = yield* Ref.make(
			Chunk.empty<{
				readonly orgId: OrgId
				readonly ruleId: AlertRuleId
				readonly grouped: boolean
				readonly staleGroupKeys: ReadonlyArray<string> | undefined
			}>(),
		)
		const clearErrorTargets = yield* Ref.make(
			Chunk.empty<{
				readonly orgId: OrgId
				readonly ruleId: AlertRuleId
			}>(),
		)

		const persistEvaluationError = Effect.fnUntraced(function* (
			row: StoredAlertRuleRow,
			rawMessage: string,
			failureCategory: string,
			ruleAtFault: boolean,
			failure: { readonly kind: AlertEvaluationErrorKind | null; readonly durationMs: number },
		) {
			const failedAt = yield* now
			const message = Str.slice(0, 500)(rawMessage)

			// Audit row: a failed evaluation is a check that produced no
			// observation — record it so the check history has no silent gaps.
			yield* Ref.update(
				pendingChecks,
				Chunk.append({
					OrgId: row.orgId,
					RuleId: row.id,
					GroupKey: UNGROUPED_GROUP_KEY,
					Timestamp: toIngestDateTime64(failedAt),
					Status: "error",
					SkipReason: "",
					SignalType: row.signalType,
					Comparator: row.comparator,
					Threshold: row.threshold,
					ObservedValue: null,
					SampleCount: 0,
					WindowMinutes: row.windowMinutes,
					WindowStart: toIngestDateTime64(
						Num.subtract(tickWindowEndMs, Num.multiply(row.windowMinutes, 60_000)),
					),
					WindowEnd: toIngestDateTime64(tickWindowEndMs),
					ConsecutiveBreaches: 0,
					ConsecutiveHealthy: 0,
					IncidentId: null,
					IncidentTransition: "none",
					EvaluationDurationMs: failure.durationMs,
					ErrorMessage: message,
					ErrorCategory: failureCategory,
					Level: "",
				}),
			)

			// An outage keeps the check row but not lastError, so the rule is not shown
			// as broken for a fault that is not its own.
			if (!ruleAtFault) return

			// Persist the failure to alert_rule_states so listRules/Electric can
			// surface it. Churn-gated (the states shape is Electric-synced): skip
			// when the same message was written within the heartbeat window, and
			// never clobber the state-machine counters in the conflict set.
			// Best-effort: recording a failure must not itself fail the tick.
			yield* Effect.gen(function* () {
				const state =
					(yield* dbExecute((db) =>
						db.run(
							PG.from(AlertRuleStates)
								.select("lastError", "lastEvaluatedAt")
								.where(($) => [
									$.orgId.eq(row.orgId),
									$.ruleId.eq(row.id),
									$.groupKey.eq(UNGROUPED_GROUP_KEY),
								])
								.limit(1),
						),
					))[0] ?? null
				const unchanged =
					state != null &&
					state.lastError === message &&
					state.lastEvaluatedAt != null &&
					Num.subtract(failedAt, state.lastEvaluatedAt) < STATE_HEARTBEAT_MS
				if (unchanged) return
				yield* dbExecute((db) =>
					db.run(
						PG.insertInto(AlertRuleStates)
							.values({
								orgId: row.orgId,
								ruleId: row.id,
								groupKey: UNGROUPED_GROUP_KEY,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								lastStatus: null,
								lastValue: null,
								lastSampleCount: null,
								lastEvaluatedAt: failedAt,
								lastError: message,
								lastErrorKind: failure.kind,
								updatedAt: failedAt,
							})
							.onConflictDoUpdate({
								target: ["orgId", "ruleId", "groupKey"],
								set: {
									lastError: message,
									lastErrorKind: failure.kind,
									lastEvaluatedAt: failedAt,
									updatedAt: failedAt,
								},
							}),
					),
				)
			}).pipe(
				Effect.tapError((persistError) =>
					Effect.logWarning("Failed to persist alert evaluation error").pipe(
						Effect.annotateLogs({
							ruleId: row.id,
							message: persistError.message,
						}),
					),
				),
				Effect.ignore,
			)
		})

		// The rule's query hit its time or memory limit. Three times in a row slows the rule to
		// the next interval with a larger limit, written without `updatedAt` so it is not an edit.
		const recordQueryLimitFailure = (
			row: StoredAlertRuleRow,
			claimedAt: number,
			kind: AlertEvaluationErrorKind,
		) =>
			Effect.gen(function* () {
				const counted = yield* dbExecute((db) =>
					db.run(
						PG.update(AlertRuleClaims)
							.set(($) => ({
								consecutiveLimitFailures: $.consecutiveLimitFailures.add(1),
							}))
							// Under this check's claim: an edit since replaced it and starts a fresh count.
							.where(($) => [$.ruleId.eq(row.id), $.lastScheduledAt.eq(claimedAt)])
							.returning(($) => ({ failures: $.consecutiveLimitFailures })),
					),
				)
				if ((counted[0]?.failures ?? 0) < SLOWDOWN_AFTER_LIMIT_FAILURES) return
				const fromMinutes = alertRuleIntervalMinutes(row)
				const toMinutes = nextSlowerAlertInterval(
					fromMinutes,
					row.windowMinutes,
					kind === "query_too_much_memory" ? "memory" : "time",
				)
				if (toMinutes === null) return
				const slowedAt = yield* now
				yield* dbExecute((db) =>
					db.transaction(
						Effect.andThen(
							db.run(
								PG.update(AlertRules)
									.set({ slowedIntervalMinutes: toMinutes, slowedAt })
									// Fenced on the version that failed: an edit since has its own fresh start.
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.id.eq(row.id),
										$.updatedAt.eq(row.updatedAt),
									]),
							),
							db.run(
								PG.update(AlertRuleClaims)
									.set({ consecutiveLimitFailures: 0 })
									.where(($) => [$.ruleId.eq(row.id)]),
							),
						),
					),
				)
				yield* Metric.update(AlertingMetrics.rulesSlowedTotal, 1)
				yield* Effect.logWarning("Alert rule slowed down after repeated query limit failures").pipe(
					Effect.annotateLogs({
						workerId,
						ruleId: row.id,
						orgId: row.orgId,
						fromIntervalMinutes: fromMinutes,
						toIntervalMinutes: toMinutes,
					}),
				)
			}).pipe(
				// Best-effort like the error it follows: the rule still retries on its interval.
				Effect.ignore({
					log: "Warn",
					message: "Failed to record an alert rule query limit failure",
				}),
			)

		const recordEvaluationFailure = Effect.fnUntraced(function* (
			row: StoredAlertRuleRow,
			error: { readonly message: string },
			failureCategory: string,
			failure: {
				readonly kind: AlertEvaluationErrorKind
				readonly durationMs: number
				/** The claim the failed check ran under. */
				readonly claimedAt: number
			},
			fields?: {
				readonly upstreamStatus?: number
				readonly quotaSetting?: string
				readonly pipe?: string
			},
		) {
			yield* Ref.update(evaluationFailureCount, (count) => Num.increment(count))
			yield* Metric.update(AlertingMetrics.evaluationFailuresTotal, 1)
			yield* Effect.logError("Alert rule evaluation failed").pipe(
				Effect.annotateLogs({
					workerId,
					ruleId: row.id,
					orgId: row.orgId,
					failureCategory,
					errorKind: failure.kind,
					errorMessage: error.message,
					upstreamStatus: fields?.upstreamStatus,
					quotaSetting: fields?.quotaSetting,
					pipe: fields?.pipe,
				}),
			)
			yield* persistEvaluationError(row, error.message, failureCategory, true, failure)
			if (isQueryLimitFailure(failure.kind))
				yield* recordQueryLimitFailure(row, failure.claimedAt, failure.kind)
		})

		// The warehouse itself is down (a 5xx or unreachable backend): the rule is
		// fine, so this is a skip, not a failure. Logged once per org per tick.
		const recordWarehouseUnavailableSkip = Effect.fnUntraced(function* (
			row: StoredAlertRuleRow,
			error: { readonly message: string },
			failureCategory: string,
			upstreamStatus: number | undefined,
			durationMs: number,
		) {
			yield* Ref.update(warehouseUnavailableSkips, (skips) =>
				HashMap.set(skips, row.orgId, {
					rules: Option.match(HashMap.get(skips, row.orgId), {
						onNone: () => 1,
						onSome: (entry) => Num.increment(entry.rules),
					}),
					upstreamStatus,
					message: error.message,
				}),
			)
			yield* Metric.update(AlertingMetrics.rulesSkippedTotal, 1)
			yield* persistEvaluationError(row, error.message, failureCategory, false, {
				kind: null,
				durationMs,
			})
		})

		// No claim and no evaluation starts after `deadline`, and an evaluation
		// cannot run past it, so a rule's warehouse work ends before its claim
		// (dated at or after tickStart) expires and the next tick re-claims it.
		// Rules not started are left unclaimed or expire, and run next tick.
		const deadline = Num.sum(
			tickStart,
			Num.ReducerMin.combine(
				lane.tickBudgetMs(),
				Num.subtract(lane.lockTtlMs, SCHEDULER_LOCK_MARGIN_MS),
			),
		)
		const deferredRules = yield* Ref.make(0)
		const deferRules = (count: number) => Ref.update(deferredRules, (n) => Num.sum(n, count))
		// Claims released after the pool drains, so these rules are due next tick: won but
		// never started, failed, or (with their earlier claim) never claimed this tick.
		const retryClaims = yield* Ref.make(Chunk.empty<{ id: AlertRuleId; timestamp: number }>())
		const retryUnclaimed = (chunk: ReadonlyArray<StoredAlertRuleRow>) =>
			Ref.update(
				retryClaims,
				Chunk.appendAll(
					Chunk.fromIterable(
						Arr.filterMap(chunk, (row) => {
							// A live claim belongs to another tick still evaluating the rule.
							const claimedAt = lastClaimedAt.get(row.id) ?? 0
							return claimedAt > 0 && claimedAt < Num.subtract(tickStart, lane.lockTtlMs)
								? Result.succeed({ id: row.id, timestamp: claimedAt })
								: Result.failVoid
						}),
					),
				),
			)
		const evaluatedRules = yield* Ref.make(0)
		const earlyWakes = yield* makeEarlyDeliveryWakes
		// Orgs whose warehouse was down (5xx or unreachable) on a rule this tick.
		// Their other rules are skipped rather than evaluated: each would fail the
		// same way while holding one of the five evaluation lanes. A timeout does
		// not trip it: that may be one rule's query or the tick's own deadline.
		const unavailableOrgs = yield* Ref.make(HashSet.empty<OrgId>())
		const markOrgUnavailable = (orgId: OrgId) => Ref.update(unavailableOrgs, HashSet.add(orgId))

		// A budget has no rolling window to snap. It is judged at its claim's own time, which
		// is what its incident's `firstTriggeredAt` records: the two name the same period.
		const evaluateBeforeDeadline = (
			row: StoredAlertRuleRow,
			rule: NormalizedRule,
			claimedAt: number,
			logCount?: LogCountRead,
		) =>
			Effect.flatMap(now, (startedAt) =>
				evaluateRule(
					row.orgId,
					rule,
					rule.costBudget === null ? tickWindowEndMs : claimedAt,
					logCount,
				).pipe(
					Effect.timeoutOrElse({
						duration: Duration.millis(
							Num.ReducerMax.combine(
								0,
								Num.ReducerMin.combine(
									lane.evalTimeoutMs(row),
									Num.subtract(deadline, startedAt),
								),
							),
						),
						orElse: () =>
							Effect.fail(
								new QueryEngineTimeoutError({
									message: "Alert evaluation exceeded the scheduler tick deadline",
								}),
							),
					}),
				),
			)

		// A rule whose claim this tick won. `timestamp` is its chunk's claim time,
		// which processEvaluation stamps on state and incident rows.
		const evaluateClaimedRule = (
			row: StoredAlertRuleRow,
			timestamp: number,
			startedAt: number,
			logCount?: LogCountRead,
		) =>
			Effect.gen(function* () {
				// Uptime rules never read the warehouse, so its outage does not skip them.
				if (row.signalType !== "uptime" && row.signalType !== "anomaly") {
					const unavailable = yield* Ref.get(unavailableOrgs)
					if (HashSet.has(unavailable, row.orgId)) {
						return yield* new WarehouseUpstreamError({
							message: "Skipped: this org's warehouse failed earlier in the tick",
							pipeName: "alertEvaluation",
						})
					}
				}
				const ruleStart = yield* now
				const normalized = yield* normalizeRuleRow(row)
				const stateWrites: RuleStateWrites = yield* Ref.make(emptyRuleStateBuffer)
				const flushingStates = withRuleStateFlush(
					{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
					stateWrites,
					pendingChecks,
				)

				if (normalized.serviceNames.length > 1 && normalized.signalType !== "anomaly") {
					const serviceRules = yield* perServiceRules(normalized)
					yield* Effect.forEach(serviceRules, ({ groupKey, rule }) =>
						Effect.gen(function* () {
							const observations = yield* evaluateBeforeDeadline(row, rule, timestamp)
							// A service with no rows at all used to be dropped here,
							// which left its open incident frozen for as long as it
							// stayed quiet. An empty window is an observation too,
							// the same one the ungrouped path derives, and its open
							// incident goes through the liveness gate like any other.
							const evaluation =
								observations[0]?.evaluation ??
								applyEvaluationLogic(rule, {
									value: null,
									sampleCount: 0,
									hasData: false,
								})
							yield* recordEvaluationStatus(evaluation)
							yield* processEvaluation(
								row,
								normalized,
								evaluation,
								groupKey,
								timestamp,
								pendingChecks,
								issueBudget,
								pendingTriages,
								pushBudget,
								prefetch,
								stateWrites,
								tickWindowEndMs,
							)
						}),
					).pipe(flushingStates)

					yield* resolveOrphanedGroupIncidents(
						row.orgId,
						normalized.id,
						normalized,
						HashSet.fromIterable(normalized.serviceNames),
						timestamp,
						prefetch.openIncidentsForRule(row.orgId, row.id),
						pushBudget,
						{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
					)
					const currentTimeMs = yield* now
					yield* Metric.update(
						AlertingMetrics.ruleEvaluationDurationMs,
						Num.subtract(currentTimeMs, ruleStart),
					)
					return
				}

				// Uniform grouped/ungrouped path. `evaluateRule` returns one
				// outcome per group already keyed in storage vocabulary: a single
				// UNGROUPED_GROUP_KEY entry (with a no-data fallback) when the
				// compiled plan is ungrouped. So both shapes flow through the
				// same loop with no key translation here.
				const results = yield* evaluateBeforeDeadline(row, normalized, timestamp, logCount)
				// An uptime rule has no plan; it is keyed by its monitor's service when linked.
				// An anomaly rule is always keyed by anomaly incident.
				const grouped =
					normalized.signalType === "anomaly"
						? true
						: normalized.signalType === "uptime"
							? Arr.some(
									results,
									(r) =>
										r.groupKey !== UNGROUPED_GROUP_KEY &&
										r.groupKey !== UPTIME_CERTIFICATE_GROUP_KEY,
								)
							: isGroupedPlan(normalized.compiledPlan)
				const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
				const included = grouped
					? Arr.filter(results, (r) => !HashSet.has(excludeSet, r.groupKey))
					: results
				// A rule that expects its groups to keep reporting checks the remembered ones
				// missing here as an empty window. An empty result names no group, so its
				// no-data row is dropped unless that key is one the rule has seen.
				const tracked = tracksAbsentGroups(normalized.compiledPlan)
				const reported = tracked
					? Arr.filter(
							included,
							(r) =>
								!r.evaluation.derivedFromNoData ||
								prefetch.stateFor(row.orgId, row.id, r.groupKey) !== null,
						)
					: included
				const reportedGroups = HashSet.fromIterable(Arr.map(reported, (r) => r.groupKey))
				const quietGroups = prefetch.quietGroupsForRule(row.orgId, row.id)
				// Resolving an absence incident by hand retires its group. A threshold incident
				// resolved by hand does not: its group going silent afterwards is news.
				const retiredGroups = HashSet.fromIterable(
					Arr.map(
						Arr.filter(quietGroups, (quiet) => quiet.readNoData),
						(quiet) => quiet.groupKey,
					),
				)
				const absent = tracked
					? planAbsentGroups({
							remembered: Arr.map(prefetch.stateKeysForRule(row.orgId, row.id), (groupKey) => {
								const known = prefetch.stateFor(row.orgId, row.id, groupKey)
								const open = prefetch.openIncidentFor(row.orgId, row.id, groupKey) !== null
								return {
									groupKey,
									lastReportedAt: known === null ? null : known.lastReportedAt,
									lastEvaluatedAt: known === null ? null : known.lastEvaluatedAt,
									firing: open || (known !== null && known.signalSince !== null),
									retired: !open && HashSet.has(retiredGroups, groupKey),
								}
							}),
							reported: reportedGroups,
							excluded: excludeSet,
							nowMs: timestamp,
						})
					: NO_ABSENT_GROUPS
				if (Arr.isReadonlyArrayNonEmpty(absent.deferred)) {
					yield* Effect.logWarning("Absent groups over the per-check cap were not checked").pipe(
						Effect.annotateLogs({
							ruleId: row.id,
							checked: absent.check.length,
							overCap: absent.deferred.length,
						}),
					)
				}
				const eligible = Arr.appendAll(
					reported,
					Arr.map(absent.check, (groupKey) => ({
						groupKey,
						evaluation: applyEvaluationLogic(normalized, EMPTY_OBSERVATION),
					})),
				)

				// Groups run a few at a time: a 100-group rule opening every incident took 15 s
				// one by one. Each runs to its end; the first failure is raised after the rest.
				yield* Effect.forEach(
					eligible,
					({ evaluation: observed, groupKey }) =>
						Effect.gen(function* () {
							// A budget's incident belongs to the period it opened in.
							const evaluation =
								normalized.costBudget === null
									? observed
									: closeLastPeriod(
											normalized.costBudget,
											observed,
											prefetch.openIncidentFor(row.orgId, row.id, groupKey)
												?.firstTriggeredAt ?? null,
											timestamp,
										)
							yield* recordEvaluationStatus(evaluation)
							yield* processEvaluation(
								row,
								normalized,
								evaluation,
								groupKey,
								timestamp,
								pendingChecks,
								issueBudget,
								pendingTriages,
								pushBudget,
								prefetch,
								stateWrites,
								tickWindowEndMs,
							)
						}).pipe(Effect.exit),
					{ concurrency: GROUP_CONCURRENCY },
				).pipe(
					Effect.flatMap((exits) =>
						Option.match(batchFailure(exits), {
							onNone: () => Effect.void,
							onSome: (failed) => failed,
						}),
					),
					flushingStates,
				)

				if (Arr.isReadonlyArrayNonEmpty(absent.forget)) {
					yield* writeUnderClaim(
						{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
						(db) =>
							db.run(
								PG.deleteFrom(AlertRuleStates).where(($) => [
									$.orgId.eq(row.orgId),
									$.ruleId.eq(row.id),
									$.groupKey.in_(...absent.forget),
								]),
							),
					)
				}

				// A group past the cap was not checked, but it has not left either: counted here so
				// the passes below neither resolve its incident nor end its flow episode.
				const evaluatedGroups = HashSet.fromIterable(
					Arr.appendAll(
						Arr.map(eligible, (r) => r.groupKey),
						absent.deferred,
					),
				)
				// A group resolved by hand that left the results has nothing left to measure,
				// which ends its quiet as a check that read no data does. Back, it opens again.
				// Judged on what the query reported: a group checked as absent has left too.
				// A retired group still remembered (its flow episode runs) keeps its quiet, or
				// the next tick would expect it again.
				const forgotten = HashSet.fromIterable(absent.forget)
				// A group silent past the rule's memory: its episode or incident ends on that alone,
				// with no telemetry check. The silence is what it fired for.
				const expiredGroups = HashSet.fromIterable(absent.expired)
				const staysRetired = (groupKey: string) =>
					tracked &&
					HashSet.has(retiredGroups, groupKey) &&
					!HashSet.has(forgotten, groupKey) &&
					prefetch.stateFor(row.orgId, row.id, groupKey) !== null
				const departedQuietIds = Arr.filterMap(quietGroups, (quiet) =>
					HashSet.has(reportedGroups, quiet.groupKey) || staysRetired(quiet.groupKey)
						? Result.failVoid
						: Result.succeed(quiet.id),
				)
				if (Arr.isReadonlyArrayNonEmpty(departedQuietIds)) {
					yield* writeUnderClaim(
						{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
						(db) =>
							db.run(
								PG.update(AlertIncidents)
									.set({ quietSince: null })
									.where(($) => [$.orgId.eq(row.orgId), $.id.in_(...departedQuietIds)]),
							),
					)
				}
				// A retired anomaly rule reports every incident it still has open, so a missing group
				// was closed elsewhere; never probe the warehouse for it.
				// A routed rule's group that left the results holds its episode the same way an
				// orphaned incident would; end it when the liveness gate believes the absence.
				const routedQuiet = Arr.isReadonlyArrayNonEmpty(prefetch.flowsFor(row.orgId, row.id))
					? Arr.flatMap(prefetch.stateKeysForRule(row.orgId, row.id), (key) => {
							const quiet = prefetch.stateFor(row.orgId, row.id, key)
							return quiet !== null &&
								quiet.signalSince !== null &&
								!HashSet.has(evaluatedGroups, key)
								? [{ groupKey: key, signalSince: quiet.signalSince }]
								: []
						})
					: []
				yield* Effect.forEach(
					routedQuiet,
					(quiet) => {
						const expired = HashSet.has(expiredGroups, quiet.groupKey)
						// Fenced to the episode the probe read: a newer one for the group stays.
						const close = (db: MapleDb) =>
							closeSignalEpisode(
								db,
								{
									orgId: row.orgId,
									ruleId: row.id,
									groupKey: quiet.groupKey,
									severity: normalized.severity,
									value: null,
									labels: {},
									nowMs: timestamp,
								},
								quiet.signalSince,
								expired ? SILENT_GROUP_RESOLVE_DETAIL : null,
							)
						if (!expired) {
							return signalEpisodeQuietEnded(
								row.orgId,
								normalized,
								quiet.groupKey,
								quiet.signalSince,
								timestamp,
							).pipe(
								Effect.flatMap((ended) =>
									ended
										? dbExecute((db) => db.transaction(close(db))).pipe(
												Effect.flatMap((woken) =>
													wakeFlowRunsAfterCommit(row.orgId, woken),
												),
											)
										: Effect.void,
								),
							)
						}
						// Forgotten with its episode, or a group that comes back on the next check
						// would count the breaches of its silence toward a new one.
						return writeUnderClaim(
							{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
							(db) =>
								Effect.gen(function* () {
									const woken = yield* close(db)
									yield* db.run(
										PG.deleteFrom(AlertRuleStates).where(($) => [
											$.orgId.eq(row.orgId),
											$.ruleId.eq(row.id),
											$.groupKey.eq(quiet.groupKey),
											$.signalSince.isNull(),
										]),
									)
									return woken
								}),
						).pipe(
							Effect.flatMap((woken) =>
								woken === undefined ? Effect.void : wakeFlowRunsAfterCommit(row.orgId, woken),
							),
						)
					},
					{ discard: true },
				)
				if (normalized.signalType !== "anomaly") {
					yield* resolveOrphanedGroupIncidents(
						row.orgId,
						normalized.id,
						normalized,
						evaluatedGroups,
						timestamp,
						prefetch.openIncidentsForRule(row.orgId, row.id),
						pushBudget,
						{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
						expiredGroups,
					)
				}

				// Self-heal state rows whose key shape contradicts the rule's
				// groupedness: a grouped rule can never legitimately own an
				// ungrouped row (left behind when this rule evaluated ungrouped,
				// or by recordEvaluationFailure), and vice versa. Orphan resolution
				// above only deletes incident-backed rows. Zero rows touched in
				// steady state, so the Electric shape stays quiet.
				//
				// Applied set-based after the loop (see `flushRuleStateHousekeeping`). Safe to
				// defer: it is scoped to this rule and this rule's own writes are
				// already done, so end-of-tick is the same state it would have seen
				// here.
				// A retired anomaly rule reports a group while its incident is open, so the rest are gone.
				// An uptime rule owns its monitor's row beside its certificate's, and an SLO rule its
				// burn's beside its budget's: both key shapes, so they too drop only the groups they
				// stopped reporting.
				const staleGroupKeys =
					normalized.signalType === "anomaly" ||
					normalized.signalType === "uptime" ||
					normalized.signalType === "slo_burn_rate"
						? Arr.filter(
								prefetch.stateKeysForRule(row.orgId, row.id),
								(key) => !HashSet.has(evaluatedGroups, key),
							)
						: undefined
				yield* Ref.update(
					selfHealTargets,
					Chunk.append({ orgId: row.orgId, ruleId: row.id, grouped, staleGroupKeys }),
				)

				const currentTimeMs = yield* now
				yield* Metric.update(
					AlertingMetrics.ruleEvaluationDurationMs,
					Num.subtract(currentTimeMs, ruleStart),
				)
			}).pipe(
				// The rule evaluated cleanly: clear any stored evaluation error.
				// Conditional on lastError IS NOT NULL so healthy steady-state
				// ticks touch zero rows (no Electric shape churn). This also
				// covers grouped/multi-service rules, whose "__total__" error row
				// is never revisited by upsertState.
				//
				// Accumulated and applied set-based after the loop. Only rules that
				// reach here are cleared, so a rule that failed this tick keeps the
				// `lastError` that `recordEvaluationFailure` just wrote for it.
				Effect.tap(() =>
					Ref.update(clearErrorTargets, Chunk.append({ orgId: row.orgId, ruleId: row.id })),
				),
				// A rule that did not finish cleanly retries next tick, not a full interval later,
				// unless its query hit its limit: it would only hit it again.
				Effect.tapCause((cause) =>
					Option.exists(Cause.findErrorOption(cause), (error) =>
						isQueryLimitFailure(evaluationErrorKind(error)),
					)
						? Effect.void
						: Ref.update(retryClaims, Chunk.append({ id: row.id, timestamp })),
				),
				// Not an evaluation failure: the tick that re-claimed the rule owns
				// its state now, so record nothing and leave the rest to it.
				Effect.catchTag("@maple/alerts/AlertRuleClaimLostError", (lost) =>
					Effect.logWarning("Alert rule claim lost mid-evaluation; stopping this rule").pipe(
						Effect.annotateLogs({
							workerId,
							ruleId: lost.ruleId,
							claimedAt: lost.claimedAt,
							currentClaimAt: lost.currentClaimAt ?? undefined,
						}),
					),
				),
				Effect.catch((error) =>
					Option.match(warehouseOutageOf(error), {
						onSome: (outage) =>
							markOrgUnavailable(row.orgId).pipe(
								Effect.andThen(
									Effect.flatMap(now, (failedAt) =>
										recordWarehouseUnavailableSkip(
											row,
											outage,
											outage.error.code,
											outage.upstreamStatus,
											Num.subtract(failedAt, startedAt),
										),
									),
								),
							),
						onNone: () =>
							Effect.flatMap(now, (failedAt) =>
								recordEvaluationFailure(
									row,
									{ message: evaluationErrorMessage(error) },
									error.error.code,
									{
										kind: evaluationErrorKind(error),
										durationMs: Num.subtract(failedAt, startedAt),
										claimedAt: timestamp,
									},
									"pipeName" in error
										? {
												pipe: error.pipeName,
												...(isWarehouseQuotaExceeded(error)
													? {
															quotaSetting: error.setting,
														}
													: undefined),
												...(hasUpstreamStatus(error) &&
												error.upstreamStatus !== undefined
													? {
															upstreamStatus: error.upstreamStatus,
														}
													: undefined),
											}
										: undefined,
								),
							),
					}),
				),
				// A crash in one rule must not end the tick for every rule after it.
				Effect.catchDefect((defect) =>
					Effect.logError("Alert rule evaluation crashed").pipe(
						Effect.annotateLogs({
							ruleId: row.id,
							orgId: row.orgId,
							cause: summarizeCause(Cause.die(defect)),
						}),
						Effect.andThen(
							Effect.flatMap(now, (failedAt) =>
								recordEvaluationFailure(
									row,
									{ message: "Internal error while evaluating this rule" },
									"defect",
									{
										kind: "other",
										durationMs: Num.subtract(failedAt, startedAt),
										claimedAt: timestamp,
									},
								),
							),
						),
					),
				),
			)

		// Rolling pool: a lane that frees pulls the next claimed rule, and the
		// next chunk is claimed only when the current one is fully handed out.
		// Lock ages stay bounded by a chunk's queueing, as before, but one slow
		// rule no longer idles the other lanes until its chunk drains.
		// Space rule starts across the spread so a tick is not one warehouse CPU burst.
		// Windows snap to the minute, so a later start reads the same data; a tick that
		// starts late gets a shorter spread, never deferrals.
		const spreadStart = yield* now
		const spreadMs = Num.ReducerMax.combine(
			0,
			Num.ReducerMin.combine(
				runtime.schedulerSpreadMs(),
				Num.subtract(Num.subtract(deadline, SCHEDULER_SPREAD_TAIL_MS), spreadStart),
			),
		)
		const startSpacingMs = dueRows.length > 0 ? Num.divideUnsafe(spreadMs, dueRows.length) : 0
		yield* Effect.annotateCurrentSpan("maple.alerting.spread_ms", Num.round(spreadMs, 0))
		const waitForStartSlot = (index: number) =>
			Effect.flatMap(now, (time) => {
				const waitMs = Num.subtract(Num.sum(spreadStart, Num.multiply(index, startSpacingMs)), time)
				return waitMs > 0 ? Effect.sleep(Duration.millis(waitMs)) : Effect.void
			})

		yield* Stream.fromIterable(
			Arr.chunksOf(
				interleaveAlertRulesByOrg(orderAlertRulesByLastClaim(dueRows, lastClaimedAt)),
				lane.claimChunkSize,
			),
		).pipe(
			Stream.mapEffect((chunk) =>
				Effect.gen(function* () {
					const claimTime = yield* now
					if (claimTime >= deadline) {
						yield* deferRules(chunk.length)
						yield* retryUnclaimed(chunk)
						return []
					}
					// Dated within the tick's own minute, which names the window it checks (never before
					// tickStart), so a tick that runs past its minute does not use up the next window.
					const timestamp = Num.ReducerMin.combine(claimTime, Num.sum(tickWindowEndMs, 59_999))
					// A failed claim skips this chunk; its rules are claimed next tick.
					const skipChunk = (cause: Cause.Cause<unknown>) =>
						Effect.logError("Alert rule chunk claim failed").pipe(
							Effect.annotateLogs({
								chunkSize: chunk.length,
								cause: summarizeCause(cause),
							}),
							Effect.andThen(deferRules(chunk.length)),
							Effect.andThen(retryUnclaimed(chunk)),
							Effect.as([]),
						)
					const claimed = yield* claimRuleChunk(
						chunk,
						timestamp,
						lane.lockTtlMs,
						tickWindowEndMs,
					).pipe(
						Effect.catch((error) => skipChunk(Cause.fail(error))),
						Effect.catchDefect((defect) => skipChunk(Cause.die(defect))),
					)
					const claimedIds = new Set(Arr.map(claimed, (row) => row.id))
					const won = Arr.filter(chunk, (row) => claimedIds.has(row.id))
					const logCounts = yield* evaluator.prepareLogCounts(won, tickWindowEndMs)
					return Arr.map(won, (row) => ({ row, timestamp, logCount: logCounts.get(row) }))
				}),
			),
			Stream.flattenIterable,
			// One at a time, so the next chunk is claimed only when its first rule's slot comes up.
			Stream.mapEffect((claimed, index) => Effect.as(waitForStartSlot(index), claimed)),
			Stream.mapEffect(
				({ row, timestamp, logCount }) =>
					Effect.flatMap(now, (startedAt) =>
						Num.sum(startedAt, lane.startRoomMs(row)) >= deadline
							? deferRules(1).pipe(
									Effect.andThen(
										Ref.update(retryClaims, Chunk.append({ id: row.id, timestamp })),
									),
								)
							: evaluateClaimedRule(row, timestamp, startedAt, logCount).pipe(
									earlyWakes.wakeAfterRule(row),
									Effect.andThen(Ref.update(evaluatedRules, (n) => Num.increment(n))),
								),
					),
				{ concurrency: lane.concurrency, unordered: true },
			),
			Stream.runDrain,
			earlyWakes.settleAfter,
		)

		const claimsToRelease = yield* Ref.get(retryClaims)
		yield* releaseClaims(Chunk.toReadonlyArray(claimsToRelease)).pipe(
			Effect.withSpan("AlertsService.releaseClaims"),
		)

		// Every rule's writes are done and its claims released; triage overlaps the tail and
		// is joined before returning, since a fiber that outlives a Worker invocation is cancelled.
		const triagesToStart = yield* Ref.get(pendingTriages)
		const triages = yield* forkRequestScoped(startPendingTriages(Chunk.toReadonlyArray(triagesToStart)))
		const deferred = yield* Ref.get(deferredRules)
		yield* Effect.annotateCurrentSpan("maple.alerting.rules_deferred", deferred)
		if (deferred > 0) {
			yield* Effect.logWarning("Alert scheduler tick deadline reached").pipe(
				Effect.annotateLogs({ workerId, deferredRules: deferred }),
			)
		}

		// One warning per org for a warehouse outage, however many of its rules it hit.
		const unavailable = yield* Ref.get(warehouseUnavailableSkips)
		const unavailableSkipCount = HashMap.reduce(unavailable, 0, (n, entry) => Num.sum(n, entry.rules))
		yield* Effect.annotateCurrentSpan(
			"maple.alerting.rules_skipped_warehouse_unavailable",
			unavailableSkipCount,
		)
		yield* Effect.forEach(
			unavailable,
			([orgId, entry]) =>
				Effect.logWarning("Alert rule evaluations skipped: warehouse unavailable").pipe(
					Effect.annotateLogs({
						workerId,
						orgId,
						skippedRules: entry.rules,
						upstreamStatus: entry.upstreamStatus,
						errorMessage: entry.message,
					}),
				),
			{ discard: true },
		)

		const selfHeal = yield* Ref.get(selfHealTargets)
		const clearErrors = yield* Ref.get(clearErrorTargets)
		const housekeeping = flushRuleStateHousekeeping(
			Chunk.toReadonlyArray(selfHeal),
			Chunk.toReadonlyArray(clearErrors),
			tickStart,
			limitFailures,
		).pipe(Effect.withSpan("AlertsService.flushRuleStateHousekeeping"))

		// One card per rule for everything its share held back, in place of
		// the banners themselves. After the whole rule loop, so a rule that
		// broke across forty groups is one digest rather than one per chunk.
		// Best-effort like every other push: a digest is a courtesy, and it
		// must never fail the tick that produced it.
		const suppressedRules = yield* pushBudget.suppressed
		const digests = Effect.forEach(
			suppressedRules,
			(rule) =>
				mobilePush.notifyIncidentDigest(rule).pipe(
					Effect.timeout("20 seconds"),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
					),
				),
			{ concurrency: 4, discard: true },
		).pipe(Effect.withSpan("AlertsService.notifyIncidentDigests"))

		const sweepDisabledRules = Effect.gen(function* () {
			const disabledRulesWithOpenIncidents = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertIncidents, "i")
						.innerJoin(AlertRules, "r", (incident, rule) =>
							incident.ruleId.eq(rule.id).and(incident.orgId.eq(rule.orgId)),
						)
						.select(($) => ({ ruleId: $.ruleId, orgId: $.orgId }))
						.where(($) => [$.status.eq("open"), $.flowId.isNull(), $.r.enabled.eq(false)])
						.distinct(),
				),
			)
			yield* Effect.forEach(disabledRulesWithOpenIncidents, ({ ruleId, orgId }) =>
				Effect.gen(function* () {
					const ruleRow = (yield* dbExecute((db) =>
						db.run(
							selectStoredAlertRules()
								.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
								.limit(1),
						),
					))[0]
					if (ruleRow == null) return
					const normalized = yield* normalizeRuleRow(ruleRow)
					// Budgeted: a sweep that resolves every incident of every
					// disabled rule is exactly the shape that storms phones.
					yield* resolveDisabledRule(orgId, normalized, pushBudget)
				}).pipe(isolate("Disabled alert rule sweep failed", { ruleId, orgId })),
			)
		})

		// The history rows go out on their own fiber so a stalled insert never holds the
		// delivery drain; runSchedulerTick joins it before the tick returns.
		const accumulatedChecks = yield* Ref.getAndSet(pendingChecks, Chunk.empty())
		const checkIngestFiber = yield* forkRequestScoped(
			ingestAlertChecks(Chunk.toReadonlyArray(accumulatedChecks)),
		)
		yield* Ref.set(checkIngest, Option.some(checkIngestFiber))

		// Every rule's writes are done, and these steps do not read each other's writes:
		// disabled rules are never in the housekeeping lists, and the sweep only resolves,
		// which adds nothing to the digests. Run together; a failure still fails the tick.
		// One lane sweeps, so two lanes never resolve the same disabled rule's incidents.
		const tail = yield* Effect.all(
			Arr.map(
				laneName === "standard"
					? [housekeeping, digests, sweepDisabledRules]
					: [housekeeping, digests],
				Effect.exit,
			),
			{ concurrency: "unbounded" },
		)
		yield* Effect.forEach(tail, (exit) => exit, { discard: true })

		yield* Fiber.join(triages)

		const evaluatedCount = yield* Ref.get(evaluatedRules)
		yield* Metric.update(AlertingMetrics.rulesEvaluatedTotal, evaluatedCount)
		return {
			evaluatedCount,
			evaluationFailureCount: yield* Ref.get(evaluationFailureCount),
			warehouseUnavailableSkipCount: unavailableSkipCount,
			deferredCount: deferred,
		}
	})

	return { evaluateScheduledRules } as const
}
