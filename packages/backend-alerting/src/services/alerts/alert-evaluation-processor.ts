import {
	highestBreachedLevel,
	maxSeverity,
	planAlertLifecycle,
	type AlertLifecycleInput,
} from "@maple/alerting-core"
import type { AlertEventType as AlertEventTypeValue } from "@maple/domain/http"
import { costBudgetPeriodWindow } from "@maple/domain/cost-budget"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertIncidentEvents,
	AlertIncidents,
	type AlertIncidentRow,
	AlertMemberNotifications,
	AlertRuleStates,
	type AlertRuleStateRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Chunk,
	DateTime,
	Effect,
	Exit,
	HashMap,
	Metric,
	Option,
	Ref,
	Schema,
	String as Str,
} from "effect"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { maybeEnqueueTriage, type MaybeEnqueueTriageInput } from "@maple/backend-errors/ai-triage-enqueue"
import {
	InvestigationStarter,
	type InvestigationStarterApi,
} from "@maple/backend-errors/InvestigationStarter"
import { escalateAlertIssue, upsertAlertIssue } from "@maple/backend-errors/issue-hub"
import { openForAlertIncident } from "@maple/backend-alerting/status-pages/auto-incidents"
import { makeResolveRouting } from "./alert-stale-groups"
import { nextIncidentEventTime } from "./alert-incident-event-time"
import { SKIPPED_POST_PREFIX } from "@maple/backend-notifications/alert-delivery-rows"
import {
	alignDueEscalationStep,
	endEscalationRunsAbove,
	refreshEscalationRunPayload,
	startEscalationRun,
} from "./alert-escalation-runs"
import {
	closeSignalEpisode,
	openSignalEpisode,
	setSignalSeverity,
	virtualSignalIncident,
	wakeFlowRunsAfterCommit,
	type SignalEpisode,
} from "./alert-flow-routing"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { IncidentPushBudget } from "./alert-push-budget"
import { escalationChainFor, escalationChainTierFor, ruleAtSeverity } from "./alert-thresholds"
import type { NormalizedRule, StoredAlertRuleRow } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertIncidentResolution } from "./alert-incident-resolution"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import {
	AlertRuleClaimLostError,
	anomalyIncidentLabels,
	clearedAcknowledgement,
	decodeAlertEscalationRunIdSync,
	decodeAlertEventTypeSync,
	decodeAlertFlowRunIdSync,
	decodeAlertIncidentEventIdSync,
	decodeAlertIncidentIdSync,
	decodeAlertSeveritySync,
	endsQuiet,
	readsData,
	flapWindowMinutesFor,
	incidentLabels,
	isStandingWarning,
	makeSyntheticResolveEvaluation,
	reminderMinutesFor,
	ruleForResolve,
	STATE_HEARTBEAT_MS,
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
	const {
		writeUnderClaim,
		livenessServicesForIncident,
		livenessWindowMinutes,
		telemetryStillFlowing,
		decideLivenessGate,
		signalEpisodeQuietEnded,
		recordHold,
	} = ruleClaims
	const {
		syncStatusPages,
		pushIncidentNotification,
		prepareIncidentNotification,
		prepareIncidentDeliveries,
		prepareEscalationStart,
		findActiveSilence,
		insertIncidentDeliveries,
		pushQueuedNotification,
	} = notifications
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

	const processEvaluation = Effect.fn("AlertsService.processEvaluation")(function* (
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
		// The incident and its notifications name the threshold this check was judged against.
		const normalized = withTierThresholds(storedRule, evaluation.tierThresholds)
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
		const heldOpenState = yield* Ref.make(
			Option.none<(db: MapleDb) => Effect.Effect<unknown, MapleDbError>>(),
		)
		const evaluateTransition = Effect.fnUntraced(function* () {
			// Both reads come from the tick-head prefetch rather than a query per
			// group. Safe because this function is the only writer of either key
			// and runs at most once per key per tick — see `loadTickPrefetch`.
			const state = prefetch.stateFor(row.orgId, row.id, groupKey)

			// The open incident for this group, via the unique
			// (orgId, ruleId, status, groupKey) combination. Composite group
			// keys make serviceName ambiguous, so groupKey is authoritative.
			const openIncident = prefetch.openIncidentFor(row.orgId, row.id, groupKey)
			// A rule a live flow reads opens no incident: its episodes start flow runs. A shadow
			// flow only watches: the rule alerts as before and its episodes start shadow runs.
			const flows = prefetch.flowsFor(row.orgId, row.id)
			const routedFlows = Arr.filter(flows, (flow) => flow.mode === "live")
			const shadowFlows = Arr.filter(flows, (flow) => flow.mode === "shadow")

			// Default for check-history ingest: carry open-incident linkage (if any),
			// transition remains "none" unless a branch below overrides it.
			const carriedIncidentId = openIncident?.id ?? null

			// Written with the state row, so it can trail a steadily reporting group by one heartbeat.
			const reportedAt = readsData(evaluation) ? timestamp : null

			// `alert_rule_states` is Electric-synced: every write advances the shape
			// log and wakes every connected client's live long-poll. Unchanged-state
			// ticks therefore skip the upsert entirely, refreshing lastEvaluatedAt at
			// most every STATE_HEARTBEAT_MS. The equality gate deliberately ignores
			// lastValue/lastSampleCount — they float every tick for real metrics and
			// nothing downstream reads their freshness (the web client and listRules
			// consume only lastError + lastEvaluatedAt from this table); they catch up
			// on every transition/heartbeat write.
			const upsertState = Effect.fnUntraced(function* (
				fields: {
					consecutiveBreaches: number
					consecutiveHealthy: number
					historyJson: ReadonlyArray<number>
					lastStatus: string
					lastValue: number | null
					lastSampleCount: number
				},
				mode: "batch" | "now" | "withOpen",
			) {
				// Data after a check that read none: written now, or the gate would lose the report.
				const stampDue =
					reportedAt !== null &&
					state != null &&
					(state.lastReportedAt === null ||
						state.lastEvaluatedAt === null ||
						state.lastReportedAt < state.lastEvaluatedAt)
				const unchanged =
					!stampDue &&
					state != null &&
					state.consecutiveBreaches === fields.consecutiveBreaches &&
					state.consecutiveHealthy === fields.consecutiveHealthy &&
					state.historyJson.length === fields.historyJson.length &&
					Arr.every(state.historyJson, (code, index) => code === fields.historyJson[index]) &&
					state.lastStatus === fields.lastStatus &&
					state.lastError == null &&
					state.lastEvaluatedAt != null &&
					Num.subtract(timestamp, state.lastEvaluatedAt) < STATE_HEARTBEAT_MS
				const stateRow: AlertRuleStateRow = {
					orgId: row.orgId,
					ruleId: row.id,
					groupKey,
					...fields,
					lastEvaluatedAt: timestamp,
					// An empty window leaves it where it was: it dates the group's silence.
					lastReportedAt: reportedAt ?? state?.lastReportedAt ?? null,
					lastError: null,
					lastErrorKind: null,
					// Kept by the upserts below, which never set them; flow routing writes them.
					signalSince: state?.signalSince ?? null,
					signalSeverity: state?.signalSeverity ?? null,
					updatedAt: timestamp,
				}
				const write = (db: MapleDb) =>
					db.run(
						PG.insertInto(AlertRuleStates)
							.values(stateRow)
							.onConflictDoUpdate({
								target: ["orgId", "ruleId", "groupKey"],
								set: {
									...fields,
									lastEvaluatedAt: timestamp,
									...(reportedAt === null ? undefined : { lastReportedAt: reportedAt }),
									lastError: null,
									lastErrorKind: null,
									updatedAt: timestamp,
								},
							}),
					)
				// A prior claimant may have persisted the same healthy counters before losing
				// its claim. Refresh the timestamp only if we actually resolve the incident.
				if (unchanged) return write
				if (mode === "batch")
					return yield* Ref.update(stateWrites, (buffer) => ({
						...buffer,
						rows: HashMap.set(buffer.rows, groupKey, stateRow),
					}))
				if (mode === "withOpen") return yield* Ref.set(heldOpenState, Option.some(write))
				yield* writeUnderClaim(claim, write)
			})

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
								history: state.historyJson,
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

			let lifecycle = yield* planAlertLifecycle(lifecycleInput)
			// Persist the counter/state decision before follow-up adapter work, as
			// before extraction. A failed flap-history or liveness query must not
			// discard an evaluation that already completed successfully.
			// A group with no incident or hold work only changes its state row,
			// so that row joins the rule's batched upsert. A group opening its own incident,
			// with no flow on the rule, writes the row in the incident's fence; any other now.
			const refreshOnResolve = yield* upsertState(
				{
					consecutiveBreaches: lifecycle.state.consecutiveBreaches,
					consecutiveHealthy: lifecycle.state.consecutiveHealthy,
					historyJson: lifecycle.state.history,
					lastStatus: evaluation.status,
					lastValue: evaluation.value,
					lastSampleCount: evaluation.sampleCount,
				},
				lifecycle.transition === "none" && lifecycle.hold === null
					? "batch"
					: // A flow marks the episode on this row before the open, so it must exist first.
						lifecycle.transition === "opened" && flows.length === 0
						? "withOpen"
						: "now",
			)

			const groupBy = normalized.groupBy ?? []
			const episode: SignalEpisode = {
				orgId: row.orgId,
				ruleId: row.id,
				groupKey,
				severity: lifecycle.severity ?? normalized.severity,
				value: evaluation.value,
				labels: groupBy.length === 1 && groupBy[0] !== undefined ? { [groupBy[0]]: groupKey } : {},
				nowMs: timestamp,
			}
			const routedResult = {
				transition: "none" as const,
				incidentId: null,
				openedIncidentId: null,
				consecutiveBreaches: lifecycle.state.consecutiveBreaches,
				consecutiveHealthy: lifecycle.state.consecutiveHealthy,
				severity: lifecycle.severity,
			}

			// Someone resolved this group's incident by hand while it still breached: it opens
			// nothing (no incident, no flow episode) until a check that is well, or reads nothing, lifts that.
			const holdsQuiet = Effect.gen(function* () {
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

			// A live flow took a rule whose own incident is still open (a shadow flow switched to
			// live, or a flow saved mid-breach): the rule's incident ends and the flow's runs take
			// its episode from the start. The next tick sees a routed group.
			if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident != null) {
				yield* Effect.annotateCurrentSpan({ "maple.alert_flow.handover": true })
				yield* closeIncident(row.orgId, openIncident.id, {
					actor: null,
					note: `Handed to alert flow ${Arr.join(
						Arr.map(routedFlows, (flow) => flow.name),
						", ",
					)}`,
				}).pipe(
					Effect.catchTags({
						"@maple/http/errors/AlertIncidentResolvedError": () => Effect.void,
						"@maple/http/errors/AlertIncidentNotFoundError": () => Effect.void,
					}),
				)
				// A group the rule has already resolved (by its own hysteresis) hands over nothing:
				// its next breach starts a run. One healthy check still holds the episode.
				if (lifecycle.transition !== "resolved") {
					const woken = yield* writeUnderClaim(claim, (db) =>
						openSignalEpisode(
							db,
							{
								...episode,
								severity: decodeAlertSeveritySync(openIncident.severity),
								nowMs: openIncident.firstTriggeredAt,
							},
							flows,
							() => decodeAlertFlowRunIdSync(makeUuid()),
						),
					)
					yield* wakeFlowRunsAfterCommit(row.orgId, woken)
				}
				return routedResult
			}

			if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident == null) {
				yield* Effect.annotateCurrentSpan({
					"maple.alert_flow.routed": true,
					"maple.alert_flow.signal_transition": lifecycle.transition,
				})
				if (yield* holdsQuiet) return routedResult
				if (lifecycle.transition === "opened") {
					const woken = yield* writeUnderClaim(claim, (db) =>
						openSignalEpisode(db, episode, flows, () => decodeAlertFlowRunIdSync(makeUuid())),
					)
					yield* wakeFlowRunsAfterCommit(row.orgId, woken)
				} else if (lifecycle.transition === "escalated" || lifecycle.transition === "deescalated")
					yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
				else if (lifecycle.transition === "resolved") {
					const woken = yield* writeUnderClaim(claim, (db) => closeSignalEpisode(db, episode))
					yield* wakeFlowRunsAfterCommit(row.orgId, woken)
				} else if (lifecycle.hold === "missing_telemetry" && state?.signalSince != null) {
					// The group read no data: end the episode only if telemetry it needs still flows.
					const ended = yield* signalEpisodeQuietEnded(
						row.orgId,
						normalized,
						groupKey,
						state.signalSince,
						timestamp,
					)
					if (ended) {
						const woken = yield* writeUnderClaim(claim, (db) => closeSignalEpisode(db, episode))
						yield* wakeFlowRunsAfterCommit(row.orgId, woken)
					}
				}
				return routedResult
			}

			// Starting or updating a shadow run is best effort. Ending one must
			// commit with the incident resolution and its all-clear below.
			if (Arr.isReadonlyArrayNonEmpty(shadowFlows) && lifecycle.transition !== "resolved") {
				yield* Effect.gen(function* () {
					if (lifecycle.transition === "opened") {
						const woken = yield* writeUnderClaim(claim, (db) =>
							openSignalEpisode(db, episode, shadowFlows, () =>
								decodeAlertFlowRunIdSync(makeUuid()),
							),
						)
						yield* wakeFlowRunsAfterCommit(row.orgId, woken)
					} else if (lifecycle.transition === "escalated" || lifecycle.transition === "deescalated")
						yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
					// A shadow flow saved while the rule's incident was already open watches that
					// episode from its start, as a live flow taking it over would.
					else if (openIncident != null && state?.signalSince == null) {
						const woken = yield* writeUnderClaim(claim, (db) =>
							openSignalEpisode(
								db,
								{
									...episode,
									severity: decodeAlertSeveritySync(openIncident.severity),
									nowMs: openIncident.firstTriggeredAt,
								},
								shadowFlows,
								() => decodeAlertFlowRunIdSync(makeUuid()),
							),
						)
						yield* wakeFlowRunsAfterCommit(row.orgId, woken)
					}
				}).pipe(
					Effect.catchIf(
						(error) => !Schema.is(AlertRuleClaimLostError)(error),
						(error) =>
							Effect.annotateCurrentSpan({
								"maple.alert_flow.shadow_write_failed": true,
							}).pipe(
								Effect.andThen(Effect.logWarning("Shadow flow episode write failed")),
								Effect.annotateLogs({
									orgId: row.orgId,
									"maple.alert.rule_id": row.id,
									"error.message": error.message,
								}),
							),
					),
				)
			}

			if (yield* holdsQuiet)
				return {
					transition: "none" as const,
					incidentId: null,
					openedIncidentId: null,
					consecutiveBreaches: lifecycle.state.consecutiveBreaches,
					consecutiveHealthy: lifecycle.state.consecutiveHealthy,
					severity: lifecycle.severity,
				}

			// Ask the persistence adapter for flap history only when the pure core
			// has decided that a new incident is otherwise ready to open.
			if (lifecycle.transition === "opened") {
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
						page.status === "success" &&
						!Str.startsWith(SKIPPED_POST_PREFIX)(page.providerMessage ?? ""),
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
				lifecycle = yield* planAlertLifecycle({
					...lifecycleInput,
					flapWindowMinutes: flapWindowMinutesFor(normalized, groupKey),
					previousNotificationAtMs: neverPaged ? null : (priorNotified?.lastNotifiedAt ?? null),
					previousNotificationSeverity:
						priorNotified === null
							? null
							: decodeAlertSeveritySync(priorNotified.peakSeverity ?? priorNotified.severity),
				})
			}

			// The core requests a liveness decision for an empty skipped window
			// or a synthesized healthy value. The host owns the durable hold
			// clock and reason-specific ceilings.
			let resolveEvaluation = evaluation
			let heldForMs =
				openIncident?.heldSince == null ? 0 : Num.subtract(timestamp, openIncident.heldSince)
			if (lifecycle.hold === "missing_telemetry" && openIncident != null) {
				const liveness = yield* telemetryStillFlowing(
					row.orgId,
					normalized,
					openIncident.firstTriggeredAt,
					timestamp,
					livenessServicesForIncident(normalized, groupKey),
				)
				const gate = decideLivenessGate(
					openIncident,
					liveness,
					livenessWindowMinutes(normalized),
					timestamp,
				)
				if (gate.kind === "hold") {
					yield* recordHold(openIncident, gate, liveness, timestamp, claim)
				} else {
					heldForMs = gate.heldForMs
					resolveEvaluation =
						evaluation.skipReason === "no_data"
							? makeSyntheticResolveEvaluation(
									normalized,
									gate.reason ??
										"Auto-resolved: no data for this group while telemetry kept flowing",
								)
							: gate.reason === null
								? evaluation
								: { ...evaluation, reason: gate.reason }
					lifecycle = yield* planAlertLifecycle({
						...lifecycleInput,
						allowNoDataResolution: true,
					})
				}
			}

			if (lifecycle.transition === "opened") {
				const incidentId = decodeAlertIncidentIdSync(makeUuid())
				const inheritedNotificationAt = lifecycle.inheritedNotificationAtMs ?? null
				const openedRule = ruleAtSeverity(normalized, lifecycle.severity ?? normalized.severity)
				// An anomaly rule's incident links the anomaly it observed and shares its issue.
				const anomalyLink = evaluation.anomaly ?? null
				const labels = anomalyLink === null ? null : anomalyIncidentLabels(anomalyLink)
				const announces =
					lifecycle.notificationSuppression !== "flapping" && lifecycle.eventType === "trigger"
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
					db
						.run(
							PG.insertInto(AlertIncidents)
								.values(incident)
								.onConflictDoNothing()
								.returning("id"),
						)
						.pipe(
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
					yield* Effect.logWarning(
						"Skipped duplicate incident open: another worker won the race",
					).pipe(Effect.annotateLogs({ ruleId: row.id, groupKey }))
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
			}

			const severityChanged =
				lifecycle.transition === "escalated" || lifecycle.transition === "deescalated"
			if ((lifecycle.transition === "continued" || severityChanged) && openIncident != null) {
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
					lifecycle.eventType === "renotify" || lifecycle.eventType === "trigger"
						? lifecycle.eventType
						: null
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
				const catchUp =
					!isEscalated && owed && silence === null && openIncident.acknowledgedAt === null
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
								silence === null
									? { ...refreshedIncident, silencedAt: null }
									: refreshedIncident,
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
													PG.typedValue(
														AlertIncidents.columns.lastNotifiedAt,
														timestamp,
													),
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
													PG.typedValue(
														AlertIncidents.columns.lastNotifiedAt,
														timestamp,
													),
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
													PG.typedValue(
														AlertIncidents.columns.lastNotifiedAt,
														timestamp,
													),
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
						if (
							caughtUp.length > 0 ||
							(updated.length > 0 && isEscalated && owed && silence === null)
						)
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
				} else if (
					!isEscalated &&
					notifyEvent === "renotify" &&
					!catchUp &&
					!refreshed.isRenotified
				) {
					yield* Effect.logInfo(
						"Reminder not sent: the incident was acknowledged during this check",
					).pipe(
						Effect.annotateLogs({
							ruleId: row.id,
							incidentId: openIncident.id,
							groupKey,
						}),
					)
				} else if (notifyEvent !== null) {
					if (catchUp) {
						yield* Metric.update(AlertingMetrics.silenceCatchUpsTotal, 1)
						yield* Effect.logInfo(
							"Silence ended on an open incident: sending the held-back page",
						).pipe(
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
			}

			if (lifecycle.transition === "resolved" && openIncident != null) {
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
				yield* incidentResolution.announceResolved(
					row.orgId,
					normalized,
					resolved.outcome,
					timestamp,
					pushBudget,
				)
				return {
					transition: lifecycle.transition,
					incidentId: openIncident.id,
					openedIncidentId: null,
					consecutiveBreaches: lifecycle.state.consecutiveBreaches,
					consecutiveHealthy: lifecycle.state.consecutiveHealthy,
					severity: lifecycle.severity,
				}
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
		// A group that did not reach its open (quiet, a failed read, a failed open, or the lane's
		// deadline) still keeps its state. Cleanup is uninterruptible and the write fenced, so it
		// cannot land on a newer owner's row. A lost claim writes nothing.
		const outcome = yield* evaluateTransition().pipe(
			Effect.onExit((exit) =>
				Effect.gen(function* () {
					const held = yield* Ref.getAndSet(heldOpenState, Option.none())
					if (Option.isNone(held)) return
					if (Option.exists(Exit.findErrorOption(exit), Schema.is(AlertRuleClaimLostError))) return
					const writeState = writeUnderClaim(claim, held.value)
					// After a failure or interruption the group keeps that outcome; this one is only logged.
					yield* Exit.isSuccess(exit)
						? writeState
						: writeState.pipe(
								Effect.ignore({ log: "Warn", message: "Failed to write alert rule state" }),
							)
				}),
			),
		)

		// An anomaly can gain its issue after the alert incident opened; copy it across once.
		const linkedIssueId = evaluation.anomaly?.errorIssueId ?? null
		const linkTarget = prefetch.openIncidentFor(row.orgId, row.id, groupKey)
		if (linkedIssueId !== null && linkTarget !== null && linkTarget.errorIssueId === null) {
			yield* writeUnderClaim(claim, (db) =>
				db.run(
					PG.update(AlertIncidents)
						.set({ errorIssueId: linkedIssueId, updatedAt: timestamp })
						.where(($) => [
							$.orgId.eq(row.orgId),
							$.id.eq(linkTarget.id),
							$.status.eq("open"),
							$.errorIssueId.isNull(),
						]),
				),
			)
		}

		if (outcome.transition === "opened") {
			yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
		}
		if (outcome.transition === "resolved") {
			yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
		}
		// An anomaly incident already has its issue and AI triage; the alert must not add a second.
		// An audit detection is no fault in a service: it has no place in the triage queue,
		// and a root-cause run over telemetry has nothing to find.
		// Neither is a budget that is spent, nor a certificate to renew.
		const ownsIssue =
			normalized.signalType !== "anomaly" &&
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

	return {
		startPendingTriages,
		processEvaluation,
	} as const
}

export type AlertEvaluationProcessor = ReturnType<typeof makeAlertEvaluationProcessor>
