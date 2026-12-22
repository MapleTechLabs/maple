/**
 * Live and shadow alert-flow episode handoff during rule evaluation.
 *
 * A rule a live flow reads opens no incident of its own: its episodes start/update/close flow runs.
 * A shadow flow only watches: the rule alerts as before and its episodes start shadow runs.
 */
import type { AlertLifecyclePlan } from "@maple/alerting-core"
import type { AlertIncidentRow, AlertRuleStateRow } from "@maple/db/tables"
import { flowHandoffNote } from "@maple/backend-notifications/delivery/resolution-notes"
import { Array as Arr, Effect, Schema } from "effect"
import {
	closeSignalEpisode,
	openSignalEpisode,
	setSignalSeverity,
	wakeFlowRunsAfterCommit,
	type RoutingFlow,
	type SignalEpisode,
} from "./alert-flow-routing"
import type { AlertIncidentResolution } from "./alert-incident-resolution"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { NormalizedRule, StoredAlertRuleRow } from "./AlertRuleModel"
import {
	AlertRuleClaimLostError,
	decodeAlertFlowRunIdSync,
	decodeAlertSeveritySync,
	type EvaluatedRule,
	type RuleClaim,
} from "./alert-service-shared"

export const buildSignalEpisode = (
	row: StoredAlertRuleRow,
	normalized: NormalizedRule,
	groupKey: string,
	lifecycle: AlertLifecyclePlan,
	evaluation: EvaluatedRule,
	timestamp: number,
): SignalEpisode => {
	const groupBy = normalized.groupBy ?? []
	return {
		orgId: row.orgId,
		ruleId: row.id,
		groupKey,
		severity: lifecycle.severity ?? normalized.severity,
		value: evaluation.value,
		labels: groupBy.length === 1 && groupBy[0] !== undefined ? { [groupBy[0]]: groupKey } : {},
		nowMs: timestamp,
	}
}

export interface LiveFlowHandoverInput {
	readonly row: StoredAlertRuleRow
	readonly openIncident: AlertIncidentRow
	readonly flows: ReadonlyArray<RoutingFlow>
	readonly routedFlows: Arr.NonEmptyReadonlyArray<RoutingFlow>
	readonly lifecycle: AlertLifecyclePlan
	readonly episode: SignalEpisode
	readonly claim: RuleClaim
	readonly makeUuid: () => string
	readonly closeIncident: AlertIncidentResolution["closeIncident"]
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
}

/**
 * A live flow took a rule whose own incident is still open (a shadow flow switched to live, or a
 * flow saved mid-breach): the rule's incident ends and the flow's runs take its episode from the
 * start. The next tick sees a routed group.
 */
export const handleLiveFlowHandover = Effect.fnUntraced(function* (input: LiveFlowHandoverInput) {
	const {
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
	} = input
	yield* Effect.annotateCurrentSpan({ "maple.alert_flow.handover": true })
	yield* closeIncident(row.orgId, openIncident.id, {
		actor: null,
		note: flowHandoffNote(Arr.map(routedFlows, (flow) => flow.name)),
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
})

export interface RoutedFlowEvaluationInput<E = never> {
	readonly row: StoredAlertRuleRow
	readonly normalized: NormalizedRule
	readonly groupKey: string
	readonly timestamp: number
	readonly state: AlertRuleStateRow | null | undefined
	readonly flows: ReadonlyArray<RoutingFlow>
	readonly lifecycle: AlertLifecyclePlan
	readonly episode: SignalEpisode
	readonly claim: RuleClaim
	readonly makeUuid: () => string
	readonly holdsQuiet: Effect.Effect<boolean, E>
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
	readonly signalEpisodeQuietEnded: AlertRuleClaimsApi["signalEpisodeQuietEnded"]
}

/** Handles signal episode open/severity/resolve/missing-telemetry transitions for a live-routed group. */
export const handleRoutedFlowEvaluation = Effect.fnUntraced(function* <E>(
	input: RoutedFlowEvaluationInput<E>,
) {
	const {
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
	} = input
	yield* Effect.annotateCurrentSpan({
		"maple.alert_flow.routed": true,
		"maple.alert_flow.signal_transition": lifecycle.transition,
	})
	if (yield* holdsQuiet) return
	if (lifecycle.transition === "opened") {
		const woken = yield* writeUnderClaim(claim, (db) =>
			openSignalEpisode(db, episode, flows, () => decodeAlertFlowRunIdSync(makeUuid())),
		)
		yield* wakeFlowRunsAfterCommit(row.orgId, woken)
	} else if (lifecycle.transition === "escalated" || lifecycle.transition === "deescalated") {
		yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
	} else if (lifecycle.transition === "resolved") {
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
})

export interface ShadowFlowEvaluationInput {
	readonly row: StoredAlertRuleRow
	readonly openIncident: AlertIncidentRow | null | undefined
	readonly state: AlertRuleStateRow | null | undefined
	readonly shadowFlows: Arr.NonEmptyReadonlyArray<RoutingFlow>
	readonly lifecycle: AlertLifecyclePlan
	readonly episode: SignalEpisode
	readonly claim: RuleClaim
	readonly makeUuid: () => string
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
}

/**
 * Best-effort shadow episode tracking during non-resolve evaluations. Ending a shadow episode
 * commits atomically with incident resolution in `executeResolveTransition`.
 */
export const handleShadowFlowEvaluation = Effect.fnUntraced(function* (input: ShadowFlowEvaluationInput) {
	const { row, openIncident, state, shadowFlows, lifecycle, episode, claim, makeUuid, writeUnderClaim } =
		input
	yield* Effect.gen(function* () {
		if (lifecycle.transition === "opened") {
			const woken = yield* writeUnderClaim(claim, (db) =>
				openSignalEpisode(db, episode, shadowFlows, () => decodeAlertFlowRunIdSync(makeUuid())),
			)
			yield* wakeFlowRunsAfterCommit(row.orgId, woken)
		} else if (lifecycle.transition === "escalated" || lifecycle.transition === "deescalated") {
			yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
		}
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
})
