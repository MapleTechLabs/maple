import { highestBreachedLevel, planAlertLifecycle, type AlertLifecycleInput } from "@maple/alerting-core"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import { Array as Arr, Chunk, Effect, HashMap, Metric, Number as Num, Option, Ref } from "effect"
import type { AlertRuleStateRow } from "@maple/db/tables"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { maybeEnqueueTriage, type MaybeEnqueueTriageInput } from "@maple/backend-errors/ai-triage-enqueue"
import {
	InvestigationStarter,
	type InvestigationStarterApi,
} from "@maple/backend-errors/InvestigationStarter"
import { escalateAlertIssue, upsertAlertIssue } from "@maple/backend-errors/issue-hub"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import {
	applyFlapSuppression,
	applyTelemetryLivenessGate,
	checkOrClearQuietAfterManualResolve,
} from "./alert-flap-and-liveness"
import {
	buildSignalEpisode,
	handleLiveFlowHandover,
	handleRoutedFlowEvaluation,
	handleShadowFlowEvaluation,
} from "./alert-flow-handoff"
import { virtualSignalIncident } from "./alert-flow-routing"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertIncidentResolution } from "./alert-incident-resolution"
import {
	executeContinueOrSeverityTransition,
	executeOpenTransition,
	executeResolveTransition,
	type EvaluationOutcome,
} from "./alert-incident-transitions"
import type { IncidentPushBudget } from "./alert-push-budget"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import { flushHeldOpenStateOnExit, upsertAlertRuleState, type StateWriteFn } from "./alert-rule-state-writer"
import { ruleAtSeverity } from "./alert-thresholds"
import type { NormalizedRule, StoredAlertRuleRow } from "./AlertRuleModel"
import {
	decodeAlertEventTypeSync,
	decodeAlertSeveritySync,
	isStandingWarning,
	readsData,
	reminderMinutesFor,
	toIngestDateTime64,
	withTierThresholds,
	type EvaluatedRule,
	type RuleClaim,
	type RuleStateWrites,
	type TickPrefetch,
} from "./alert-service-shared"

// Investigation starts in flight at once after the rule loop. Each is a model call
// plus an agent start (1-3 s); 50 at 8 wide take about 10 s instead of 60.
const TRIAGE_START_CONCURRENCY = 8

/**
 * Whether a check of this window already counted the group: its rule failed on another group and
 * runs again. A failed check dates the rule's own row with an error, which counts nothing.
 */
const countedInWindow = (state: AlertRuleStateRow, windowEndMs: number): boolean =>
	(state.lastReportedAt !== null && state.lastReportedAt >= windowEndMs) ||
	(state.lastError === null && state.lastEvaluatedAt !== null && state.lastEvaluatedAt >= windowEndMs)

/** The group's history before this window's check, so checking the window again replaces its tick. */
const historyBeforeWindow = (state: AlertRuleStateRow, windowEndMs: number): ReadonlyArray<number> =>
	countedInWindow(state, windowEndMs) && state.lastStatus !== "skipped"
		? Arr.dropRight(state.historyJson, 1)
		: state.historyJson

/**
 * Applies the alerting lifecycle state machine to one `(rule, group)` evaluation: persists
 * hysteresis state, routes live/shadow alert-flow episodes, checks flap suppression and telemetry
 * liveness holds, opens/updates/escalates/de-escalates/resolves incidents, links issue-hub items,
 * and stages `alert_checks` audit rows.
 */
export const makeAlertEvaluationProcessor = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly starter: InvestigationStarterApi
	readonly ruleClaims: AlertRuleClaimsApi
	readonly notifications: AlertIncidentNotifications
	readonly incidentResolution: AlertIncidentResolution
}) => {
	const { database, runtime, starter, ruleClaims, notifications, incidentResolution } = options
	const { writeUnderClaim, signalEpisodeQuietEnded } = ruleClaims
	const { closeIncident } = incidentResolution
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	// Investigation starts the rule loop queued, run once every rule's claim-fenced
	// writes are done and the claims are released, so a slow model call holds no
	// claim. None is dropped: incidents open once, so a skipped start never retries.
	const startPendingTriages = Effect.fn("AlertsService.startPendingTriages")(function* (
		pending: ReadonlyArray<MaybeEnqueueTriageInput>,
	) {
		yield* Effect.annotateCurrentSpan("maple.alerting.triages_pending", pending.length)
		// The starter's per-org admission lock keeps the daily quota exact under concurrency.
		yield* Effect.forEach(
			pending,
			(triage) =>
				maybeEnqueueTriage(triage).pipe(
					Effect.provideService(Database, database),
					Effect.provideService(InvestigationStarter, starter),
				),
			{ concurrency: TRIAGE_START_CONCURRENCY, discard: true },
		)
	})

	const planEvaluation = Effect.fnUntraced(function* (
		row: StoredAlertRuleRow,
		storedRule: NormalizedRule,
		evaluation: EvaluatedRule,
		groupKey: string,
		timestamp: number,
		prefetch: TickPrefetch,
		windowEndMs: number,
	) {
		// The incident and its notifications name the threshold this check was judged against.
		const normalized = withTierThresholds(storedRule, evaluation.tierThresholds)
		// Both reads come from the tick-head prefetch rather than a query per
		// group. Safe because this function is the only writer of either key
		// and runs at most once per key per tick — see `loadTickPrefetch`.
		const state = prefetch.stateFor(row.orgId, row.id, groupKey)
		const openIncident = prefetch.openIncidentFor(row.orgId, row.id, groupKey)
		// A rule a live flow reads opens no incident: its episodes start flow runs. A shadow
		// flow only watches: the rule alerts as before and its episodes start shadow runs.
		const flows = prefetch.flowsFor(row.orgId, row.id)
		const routedFlows = Arr.filter(flows, (flow) => flow.mode === "live")
		const shadowFlows = Arr.filter(flows, (flow) => flow.mode === "shadow")

		const lifecycleInput: AlertLifecycleInput = {
			policy: {
				consecutiveBreachesRequired: normalized.consecutiveBreachesRequired,
				breachWindow: normalized.breachesOutOf ?? normalized.consecutiveBreachesRequired,
				consecutiveHealthyRequired: normalized.consecutiveHealthyRequired,
				renotifyIntervalMinutes: reminderMinutesFor(normalized, groupKey),
				severities: Arr.map(normalized.thresholds, (tier) => tier.severity),
			},
			evaluation,
			state:
				state == null
					? null
					: {
							consecutiveBreaches: state.consecutiveBreaches,
							consecutiveHealthy: state.consecutiveHealthy,
							// A skipped check adds no tick, so it replaces none either.
							history:
								evaluation.status === "skipped"
									? state.historyJson
									: historyBeforeWindow(state, windowEndMs),
						},
			openIncident:
				openIncident == null
					? routedFlows.length > 0
						? virtualSignalIncident(state, decodeAlertSeveritySync, normalized.severity)
						: null
					: {
							severity: decodeAlertSeveritySync(openIncident.severity),
							firstTriggeredAtMs: openIncident.firstTriggeredAt,
							lastNotifiedAtMs: openIncident.lastNotifiedAt,
							acknowledged: openIncident.acknowledgedAt !== null,
							lastDeliveredEventType:
								openIncident.lastDeliveredEventType == null
									? null
									: decodeAlertEventTypeSync(openIncident.lastDeliveredEventType),
						},
			nowMs: timestamp,
		}

		const lifecycle = yield* planAlertLifecycle(lifecycleInput)
		// Stored state does not tell whether a silence's held-back page or a quiet's end went through.
		const mayOweWork =
			evaluation.status !== "skipped" &&
			((openIncident !== null && openIncident.silencedAt !== null) ||
				prefetch.quietFor(row.orgId, row.id, groupKey).length > 0)
		// A retry in the same minute that comes to what is already stored has nothing left to do. One
		// that still opens, resolves or notifies failed at that the first time.
		const settled =
			state !== null &&
			!mayOweWork &&
			countedInWindow(state, windowEndMs) &&
			(lifecycle.transition === "none" || lifecycle.transition === "continued") &&
			lifecycle.eventType === null &&
			lifecycle.hold === null &&
			flows.length === 0 &&
			(state.lastStatus === evaluation.status || evaluation.status === "skipped") &&
			state.historyJson.length === lifecycle.state.history.length &&
			Arr.every(state.historyJson, (code, index) => code === lifecycle.state.history[index])
		// Only decides whether the group gets a span. A breach that opens nothing and a group
		// with an open incident keep theirs: those are the ticks a missed alert is traced from.
		const quiet =
			evaluation.status !== "breached" &&
			openIncident === null &&
			lifecycle.transition === "none" &&
			lifecycle.hold === null &&
			flows.length === 0 &&
			prefetch.quietFor(row.orgId, row.id, groupKey).length === 0
		return {
			normalized,
			state,
			openIncident,
			flows,
			routedFlows,
			shadowFlows,
			lifecycleInput,
			lifecycle,
			settled,
			quiet,
		}
	})

	const applyEvaluation = Effect.fnUntraced(function* (
		plan: Effect.Success<ReturnType<typeof planEvaluation>>,
		row: StoredAlertRuleRow,
		evaluation: EvaluatedRule,
		groupKey: string,
		timestamp: number,
		pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
		issueBudget: Ref.Ref<number>,
		pendingTriages: Ref.Ref<Chunk.Chunk<MaybeEnqueueTriageInput>>,
		pushBudget: IncidentPushBudget,
		prefetch: TickPrefetch,
		stateWrites: RuleStateWrites,
		windowEndMs: number,
	) {
		const { normalized, state, openIncident, flows, routedFlows, shadowFlows, lifecycleInput } = plan
		// `timestamp` is the tick's claim on the rule. The claim can expire while
		// this runs (slow notification enrichment, a late warehouse result), so
		// every state and incident write goes through `writeUnderClaim`: once a
		// later tick re-claims the rule, the next write fails with
		// AlertRuleClaimLostError and the rest of the rule is left to that tick.
		// Slow notification reads happen before or after a write, never inside it.
		const claim: RuleClaim = {
			ruleId: row.id,
			claimedAt: timestamp,
			ruleUpdatedAt: row.updatedAt,
		}
		// A new incident's state row, held to commit in the incident's own fence.
		const heldOpenState = yield* Ref.make(Option.none<StateWriteFn>())

		const evaluateTransition = Effect.fnUntraced(function* () {
			const carriedIncidentId = openIncident?.id ?? null
			const reportedAt = readsData(evaluation) ? timestamp : null

			let lifecycle = plan.lifecycle
			// Persist the counter/state decision before follow-up adapter work, as
			// before extraction. A failed flap-history or liveness query must not
			// discard an evaluation that already completed successfully.
			const refreshOnResolve = yield* upsertAlertRuleState({
				row,
				groupKey,
				timestamp,
				reportedAt,
				state,
				fields: {
					consecutiveBreaches: lifecycle.state.consecutiveBreaches,
					consecutiveHealthy: lifecycle.state.consecutiveHealthy,
					historyJson: lifecycle.state.history,
					// A skipped retry leaves the status its window was counted under, for the next retry.
					lastStatus:
						evaluation.status === "skipped" &&
						state !== null &&
						countedInWindow(state, windowEndMs)
							? (state.lastStatus ?? evaluation.status)
							: evaluation.status,
					lastValue: evaluation.value,
					lastSampleCount: evaluation.sampleCount,
				},
				mode:
					lifecycle.transition === "none" && lifecycle.hold === null
						? "batch"
						: // A flow marks the episode on this row before the open, so it must exist first.
							lifecycle.transition === "opened" && flows.length === 0
							? "withOpen"
							: "now",
				claim,
				stateWrites,
				heldOpenState,
				writeUnderClaim,
			})

			const episode = buildSignalEpisode(row, normalized, groupKey, lifecycle, evaluation, timestamp)
			const routedResult: EvaluationOutcome = {
				transition: "none",
				incidentId: null,
				openedIncidentId: null,
				consecutiveBreaches: lifecycle.state.consecutiveBreaches,
				consecutiveHealthy: lifecycle.state.consecutiveHealthy,
				severity: lifecycle.severity,
			}

			const holdsQuiet = checkOrClearQuietAfterManualResolve({
				row,
				groupKey,
				openIncident,
				evaluation,
				lifecycle,
				claim,
				prefetch,
				writeUnderClaim,
			})

			if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident != null) {
				yield* handleLiveFlowHandover({
					row,
					openIncident,
					flows,
					routedFlows,
					lifecycle,
					episode,
					claim,
					makeUuid,
					closeIncident,
					writeUnderClaim,
				})
				return routedResult
			}

			if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident == null) {
				yield* handleRoutedFlowEvaluation({
					row,
					normalized,
					groupKey,
					timestamp,
					state,
					flows,
					lifecycle,
					episode,
					claim,
					makeUuid,
					holdsQuiet,
					writeUnderClaim,
					signalEpisodeQuietEnded,
				})
				return routedResult
			}

			if (Arr.isReadonlyArrayNonEmpty(shadowFlows) && lifecycle.transition !== "resolved") {
				yield* handleShadowFlowEvaluation({
					row,
					openIncident,
					state,
					shadowFlows,
					lifecycle,
					episode,
					claim,
					makeUuid,
					writeUnderClaim,
				})
			}

			if (yield* holdsQuiet) return routedResult

			// Ask the persistence adapter for flap history only when the pure core
			// has decided that a new incident is otherwise ready to open.
			if (lifecycle.transition === "opened") {
				lifecycle = yield* applyFlapSuppression({
					row,
					normalized,
					groupKey,
					timestamp,
					lifecycleInput,
					dbExecute,
				})
			}

			// The core requests a liveness decision for an empty skipped window
			// or a synthesized healthy value. The host owns the durable hold
			// clock and reason-specific ceilings.
			let resolveEvaluation = evaluation
			let heldForMs =
				openIncident?.heldSince == null ? 0 : Num.subtract(timestamp, openIncident.heldSince)
			if (lifecycle.hold === "missing_telemetry" && openIncident != null) {
				const livenessOutcome = yield* applyTelemetryLivenessGate({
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
				})
				lifecycle = livenessOutcome.lifecycle
				resolveEvaluation = livenessOutcome.resolveEvaluation
				heldForMs = livenessOutcome.heldForMs
			}

			if (lifecycle.transition === "opened") {
				return yield* executeOpenTransition({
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
				})
			}

			const severityChanged =
				lifecycle.transition === "escalated" || lifecycle.transition === "deescalated"
			if ((lifecycle.transition === "continued" || severityChanged) && openIncident != null) {
				return yield* executeContinueOrSeverityTransition({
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
				})
			}

			if (lifecycle.transition === "resolved" && openIncident != null) {
				return yield* executeResolveTransition({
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
				})
			}

			return {
				transition: lifecycle.transition,
				incidentId: carriedIncidentId,
				openedIncidentId: null,
				consecutiveBreaches: lifecycle.state.consecutiveBreaches,
				consecutiveHealthy: lifecycle.state.consecutiveHealthy,
				severity: lifecycle.severity,
			}
		})

		const outcome = yield* evaluateTransition().pipe(
			Effect.onExit((exit) => flushHeldOpenStateOnExit(exit, heldOpenState, claim, writeUnderClaim)),
		)

		if (outcome.transition === "opened") {
			yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
		}
		if (outcome.transition === "resolved") {
			yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
		}
		// An audit detection is no fault in a service: it has no place in the triage queue,
		// and a root-cause run over telemetry has nothing to find.
		// Neither is a budget that is spent, nor a certificate to renew.
		const ownsIssue =
			normalized.signalType !== "audit" &&
			normalized.signalType !== "cost_budget" &&
			normalized.signalType !== "smart_alert" &&
			!isStandingWarning(normalized, groupKey)
		if (ownsIssue && outcome.transition === "escalated" && outcome.severity === "critical") {
			yield* escalateAlertIssue({
				orgId: row.orgId,
				ruleId: row.id,
				groupKey,
				timestamp,
			}).pipe(Effect.provideService(Database, database))
		}

		// Issue-hub: a freshly opened incident creates/refreshes its issue
		// (kind="alert") so it lands in the unified triage queue. Budgeted per
		// tick as a storm fuse for pathological group-by rules; upsertAlertIssue
		// never fails, so the scheduler tick is isolated from issue problems.
		if (ownsIssue && outcome.openedIncidentId != null) {
			const incidentId = outcome.openedIncidentId
			const allowed = yield* Ref.modify(issueBudget, (remaining): [boolean, number] =>
				remaining > 0 ? [true, Num.decrement(remaining)] : [false, remaining],
			)
			if (allowed) {
				// The tier the incident opened at, so severity and threshold agree.
				const openedRule = ruleAtSeverity(normalized, outcome.severity ?? normalized.severity)
				const linked = yield* upsertAlertIssue({
					orgId: row.orgId,
					ruleId: row.id,
					ruleName: row.name,
					groupKey,
					signalType: normalized.signalType,
					severity: openedRule.severity,
					comparator: normalized.comparator,
					threshold: openedRule.threshold,
					thresholdUpper: openedRule.thresholdUpper,
					windowMinutes: normalized.windowMinutes,
					observedValue: evaluation.value,
					sampleCount: evaluation.sampleCount,
					incidentId,
					serviceName:
						normalized.groupBy?.[0] === "service.name"
							? groupKey
							: (normalized.serviceNames[0] ?? ""),
					timestamp,
				}).pipe(Effect.provideService(Database, database))
				// Started after the rule loop (`startPendingTriages`), off this rule's claim.
				if (linked.triage !== null) {
					yield* Ref.update(pendingTriages, Chunk.append(linked.triage))
				}
			} else {
				yield* Effect.logWarning("Alert issue upsert budget exhausted; skipping issue link").pipe(
					Effect.annotateLogs({ ruleId: row.id, incidentId, groupKey }),
				)
			}
		}

		// Record one audit row per evaluation to the Tinybird alert_checks datasource.
		const evaluationEndMs = yield* now
		const checkRow: AlertChecksRow = {
			OrgId: row.orgId,
			RuleId: row.id,
			GroupKey: groupKey,
			Timestamp: toIngestDateTime64(timestamp),
			Status: evaluation.status,
			SkipReason: evaluation.skipReason ?? "",
			SignalType: normalized.signalType,
			Comparator: normalized.comparator,
			Threshold: normalized.threshold,
			ObservedValue: evaluation.value,
			SampleCount: evaluation.sampleCount,
			WindowMinutes: normalized.windowMinutes,
			// The window the tick read, not the claim time: the claim lands later in the spread.
			WindowStart: toIngestDateTime64(
				Num.subtract(windowEndMs, Num.multiply(normalized.windowMinutes, 60_000)),
			),
			WindowEnd: toIngestDateTime64(windowEndMs),
			ConsecutiveBreaches: outcome.consecutiveBreaches,
			ConsecutiveHealthy: outcome.consecutiveHealthy,
			IncidentId: outcome.incidentId,
			// The checks API (and the iOS client) decode a closed set; a severity
			// change is a continuing incident there, and `Level` says which tier.
			IncidentTransition:
				outcome.transition === "escalated" || outcome.transition === "deescalated"
					? "continued"
					: outcome.transition,
			Level: highestBreachedLevel(evaluation.levels) ?? "",
			EvaluationDurationMs: Num.ReducerMax.combine(0, Num.subtract(evaluationEndMs, timestamp)),
			ErrorMessage: null,
			ErrorCategory: "",
		}
		// Buffer instead of POSTing per-evaluation; the scheduler tick flushes
		// all rows once at the end (one POST per orgId). Awaited flush keeps
		// the Cloudflare Worker isolate alive across the batch write.
		// A group whose state row is still buffered reports its check only once
		// `flushRuleStates` commits that row.
		const staged = yield* Ref.modify(stateWrites, (buffer) =>
			HashMap.has(buffer.rows, groupKey)
				? [true, { ...buffer, checks: Chunk.append(buffer.checks, checkRow) }]
				: [false, buffer],
		)
		if (!staged) yield* Ref.update(pendingChecks, Chunk.append(checkRow))
	})

	/** Most groups are quiet on most ticks, so only one with something to do gets a span. */
	const processEvaluation = Effect.fnUntraced(function* (
		row: StoredAlertRuleRow,
		storedRule: NormalizedRule,
		evaluation: EvaluatedRule,
		groupKey: string,
		timestamp: number,
		pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
		issueBudget: Ref.Ref<number>,
		pendingTriages: Ref.Ref<Chunk.Chunk<MaybeEnqueueTriageInput>>,
		pushBudget: IncidentPushBudget,
		prefetch: TickPrefetch,
		stateWrites: RuleStateWrites,
		windowEndMs: number,
	) {
		const plan = yield* planEvaluation(
			row,
			storedRule,
			evaluation,
			groupKey,
			timestamp,
			prefetch,
			windowEndMs,
		)
		if (plan.settled) return
		const applied = applyEvaluation(
			plan,
			row,
			evaluation,
			groupKey,
			timestamp,
			pendingChecks,
			issueBudget,
			pendingTriages,
			pushBudget,
			prefetch,
			stateWrites,
			windowEndMs,
		)
		yield* plan.quiet ? applied : applied.pipe(Effect.withSpan("AlertsService.processEvaluation"))
	})

	return {
		startPendingTriages,
		processEvaluation,
	} as const
}

export type AlertEvaluationProcessor = ReturnType<typeof makeAlertEvaluationProcessor>
