/**
 * The rule tick's half of alert flows: a rule an enabled flow reads opens no incident of its own.
 * Its breach episodes (planned by the rule's own hysteresis) start flow runs instead, and the
 * runner (`AlertFlowRunner`) takes it from there. Writes only rows, so the tick stays independent of it.
 */
import { RULE_CHANGED_RESOLVE_DETAIL } from "@maple/backend-notifications/delivery/resolution-notes"
import { signalNodesForRule, startTokens, type FlowRunContext } from "@maple/alerting-core/flows"
import type { AlertFlowGraph, AlertFlowMode } from "@maple/domain/alert-flows"
import type { AlertFlowId, AlertFlowRunId, AlertRuleId, AlertSeverity, OrgId } from "@maple/domain/http"
import type { InvestigationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertFlows, AlertRuleStates } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { Array as Arr, Effect, Exit, Option, Order } from "effect"
import { diagnosisReadyDeferred, TriggerEndedDeferred } from "./alert-flow-workflow"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { completeDeferredForActiveRuns, lockFlowGroupSlot } from "./pg-workflow-engine"

/** An enabled flow as the rule tick needs it: which rules it routes and what a run starts on. */
export interface RoutingFlow {
	readonly id: AlertFlowId
	readonly orgId: OrgId
	readonly name: string
	readonly version: number
	readonly mode: AlertFlowMode
	readonly graph: AlertFlowGraph
	readonly ruleIds: ReadonlyArray<AlertRuleId>
}

export const selectRoutingFlows = (db: MapleDb, orgIds: Arr.NonEmptyReadonlyArray<OrgId>) =>
	db
		.run(
			PG.from(AlertFlows)
				.select("id", "orgId", "name", "version", "mode", "graphJson", "ruleIdsJson")
				.where(($) => [$.orgId.in_(...orgIds), $.enabled.eq(true)]),
		)
		.pipe(
			Effect.map((rows) =>
				Arr.map(rows, (row): RoutingFlow => ({
					id: row.id,
					orgId: row.orgId,
					name: row.name,
					version: row.version,
					mode: row.mode,
					graph: row.graphJson,
					ruleIds: row.ruleIdsJson,
				})),
			),
		)

/** Flows by `${orgId}\u0000${ruleId}`, for the tick prefetch. */
export const routingFlowsByRule = (
	flows: ReadonlyArray<RoutingFlow>,
): ReadonlyMap<string, ReadonlyArray<RoutingFlow>> => {
	const byRule = new Map<string, Array<RoutingFlow>>()
	Arr.forEach(flows, (flow) =>
		Arr.forEach(flow.ruleIds, (ruleId) => {
			const key = `${flow.orgId}\u0000${ruleId}`
			byRule.set(key, Arr.append(byRule.get(key) ?? [], flow))
		}),
	)
	return byRule
}

/** The hysteresis's view of a routed group: its episode as a virtual open incident. */
export const virtualSignalIncident = (
	state: { readonly signalSince: number | null; readonly signalSeverity: string | null } | null,
	decodeSeverity: (raw: string) => AlertSeverity,
	fallback: AlertSeverity,
) =>
	state === null || state.signalSince === null
		? null
		: {
				severity: state.signalSeverity === null ? fallback : decodeSeverity(state.signalSeverity),
				firstTriggeredAtMs: state.signalSince,
				lastNotifiedAtMs: state.signalSince,
				acknowledged: false,
				lastDeliveredEventType: "trigger" as const,
			}

export interface SignalEpisode {
	readonly orgId: OrgId
	readonly ruleId: AlertRuleId
	readonly groupKey: string
	readonly severity: AlertSeverity
	readonly value: number | null
	readonly labels: Readonly<Record<string, string>>
	readonly nowMs: number
}

/** Episode began: record it, and start a run on every flow reading the rule (one active run per group). */
export const openSignalEpisode = (
	db: MapleDb,
	episode: SignalEpisode,
	flows: ReadonlyArray<RoutingFlow>,
	makeRunId: () => AlertFlowRunId,
) =>
	Effect.gen(function* () {
		// Serialize each `(flowId, groupKey)` slot in deterministic `flowId` order so a concurrent
		// terminal completion either commits before our `startFlowRun` insert or observes our
		// `AlertRuleStates.signalSince` write inside its `onComplete` handoff.
		const sortedFlowIds = Arr.sort(Arr.dedupe(Arr.map(flows, (flow) => flow.id)), Order.String)
		yield* Effect.forEach(sortedFlowIds, (flowId) => lockFlowGroupSlot(db, flowId, episode.groupKey), {
			discard: true,
		})
		yield* db.run(
			PG.update(AlertRuleStates)
				.set({ signalSince: episode.nowMs, signalSeverity: episode.severity })
				.where(($) => [
					$.orgId.eq(episode.orgId),
					$.ruleId.eq(episode.ruleId),
					$.groupKey.eq(episode.groupKey),
				]),
		)
		const started = yield* Effect.forEach(flows, (flow) => startFlowRun(db, flow, episode, makeRunId))
		const runIds: Array<AlertFlowRunId> = Arr.getSomes(started)
		// Wake active runs on these flows so any `correlate` node waiting on this sibling rule checks promptly.
		if (Arr.isReadonlyArrayNonEmpty(flows)) {
			const flowIds = Arr.map(flows, (flow) => flow.id)
			const woken = yield* db.run(
				PG.update(AlertFlowRuns)
					.set({ nextWakeAt: episode.nowMs, updatedAt: episode.nowMs })
					.where(($) => [
						$.orgId.eq(episode.orgId),
						$.flowId.in_(...flowIds),
						$.status.in_("running", "incident_open"),
					])
					.returning("id"),
			)
			for (const row of woken) {
				runIds.push(row.id)
			}
		}
		return Arr.dedupe(runIds)
	})

/**
 * One run of `flow` for an episode, starting at the episode's start. A run already active for the
 * group (the other signal of a correlation, or an older episode still finishing) keeps the slot.
 * Returns `Option.some(runId)` when a new run was inserted; callers wake `AlertFlowRunEntity`
 * AFTER the enclosing transaction commits via `wakeFlowRunsAfterCommit`.
 */
export const startFlowRun = (
	db: MapleDb,
	flow: Pick<RoutingFlow, "id" | "version" | "mode" | "graph">,
	episode: SignalEpisode,
	makeRunId: () => AlertFlowRunId,
) =>
	Option.match(Arr.head(signalNodesForRule(flow.graph, episode.ruleId)), {
		onNone: () => Effect.succeed(Option.none<AlertFlowRunId>()),
		onSome: (node) => {
			const context: FlowRunContext = {
				trigger: {
					signalNodeId: node.id,
					value: episode.value,
					severity: episode.severity,
					groupKey: episode.groupKey,
					labels: episode.labels,
				},
				signals: { [node.id]: { value: episode.value } },
				gather: {},
				diagnosis: null,
			}
			const runId = makeRunId()
			return db
				.run(
					PG.insertInto(AlertFlowRuns)
						.values({
							id: runId,
							orgId: episode.orgId,
							flowId: flow.id,
							version: flow.version,
							mode: flow.mode,
							groupKey: episode.groupKey,
							triggerRuleId: episode.ruleId,
							triggerNodeId: node.id,
							status: "running",
							tokensJson: startTokens(node.id, episode.nowMs),
							contextJson: { ...context },
							incidentId: null,
							investigationId: null,
							nextWakeAt: episode.nowMs,
							claimedAt: null,
							attempt: 0,
							failures: 0,
							acted: false,
							engineVersion: 2,
							// The episode's start: a run's recheck holds only while this episode does.
							startedAt: episode.nowMs,
							endedAt: null,
							updatedAt: episode.nowMs,
						})
						.onConflictDoNothing()
						.returning("id"),
				)
				.pipe(
					Effect.map((inserted) =>
						inserted.length > 0 ? Option.some(runId) : Option.none<AlertFlowRunId>(),
					),
				)
		},
	})

/**
 * Best-effort immediate cluster wakes for newly inserted or woken flow runs. Must only be called
 * AFTER the database transaction that wrote the rows has committed.
 */
export const wakeFlowRunsAfterCommit = (orgId: OrgId, runIds: ReadonlyArray<AlertFlowRunId>) =>
	Arr.isReadonlyArrayEmpty(runIds)
		? Effect.void
		: Effect.gen(function* () {
				const alertingCluster = yield* Effect.serviceOption(AlertingClusterWake)
				if (Option.isNone(alertingCluster)) return
				yield* Effect.forEach(
					runIds,
					(runId) =>
						alertingCluster.value
							.trigger({
								_tag: "AlertFlowRun",
								orgId,
								runId,
								immediate: true,
							})
							.pipe(
								Effect.ignore({
									log: "Warn",
									message: "Failed to wake AlertFlowRunEntity after commit",
								}),
							),
					{ concurrency: 4, discard: true },
				)
			})

/** Record the wake durably so an in-flight tick cannot replace it with its poll ceiling. */
export const recordDiagnosisReady = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	investigationId: InvestigationId,
	nowMs: number,
) {
	const woken = yield* db.run(
		PG.update(AlertFlowRuns)
			.set({ nextWakeAt: nowMs, updatedAt: nowMs })
			.where(($) => [
				$.orgId.eq(orgId),
				$.investigationId.eq(investigationId),
				$.status.in_("running", "incident_open"),
			])
			.returning("id"),
	)
	const runIds = Arr.map(woken, (row) => row.id)
	if (Arr.isReadonlyArrayNonEmpty(runIds)) {
		yield* completeDeferredForActiveRuns(db, {
			orgId,
			runIds,
			deferred: diagnosisReadyDeferred(investigationId),
			exit: Exit.succeed({ submittedAtMs: nowMs }),
			nowMs,
		})
	}
	return runIds
})

export const setSignalSeverity = (db: MapleDb, episode: SignalEpisode) =>
	db.run(
		PG.update(AlertRuleStates)
			.set({ signalSeverity: episode.severity })
			.where(($) => [
				$.orgId.eq(episode.orgId),
				$.ruleId.eq(episode.ruleId),
				$.groupKey.eq(episode.groupKey),
			]),
	)

/**
 * Episode ended: clear it and wake the runs it started, which resolve their incidents. With
 * `since`, only the episode that began then: a newer one for the group is left alone.
 * `note` replaces the all-clear's "back within its threshold" where that would be untrue.
 */
export const closeSignalEpisode = (
	db: MapleDb,
	episode: SignalEpisode,
	since: number | null = null,
	note: string | null = null,
) =>
	Effect.gen(function* () {
		const closed = yield* db.run(
			PG.update(AlertRuleStates)
				.set({ signalSince: null, signalSeverity: null })
				.where(($) => [
					$.orgId.eq(episode.orgId),
					$.ruleId.eq(episode.ruleId),
					$.groupKey.eq(episode.groupKey),
					since === null ? undefined : $.signalSince.eq(since),
				])
				.returning("groupKey"),
		)
		if (since !== null && Arr.isReadonlyArrayEmpty(closed)) return [] as ReadonlyArray<AlertFlowRunId>
		const woken = yield* db.run(
			PG.update(AlertFlowRuns)
				.set({ nextWakeAt: episode.nowMs })
				.where(($) => [
					$.orgId.eq(episode.orgId),
					$.triggerRuleId.eq(episode.ruleId),
					$.groupKey.eq(episode.groupKey),
					$.status.in_("running", "incident_open"),
				])
				.returning("id"),
		)
		const runIds = Arr.map(woken, (row) => row.id)
		yield* completeDeferredForActiveRuns(db, {
			orgId: episode.orgId,
			runIds,
			deferred: TriggerEndedDeferred,
			exit: Exit.succeed({ endedAtMs: episode.nowMs, ...(note === null ? undefined : { note }) }),
			nowMs: episode.nowMs,
		})
		return runIds
	})

/**
 * A rule edit dropped these groups (or every group): their episodes end, so the flow runs they
 * started resolve their incidents instead of waiting on groups that are no longer evaluated.
 */
export const closeSignalEpisodes = (
	db: MapleDb,
	orgId: OrgId,
	ruleId: AlertRuleId,
	groupKeys: ReadonlyArray<string> | "all",
	nowMs: number,
) =>
	groupKeys !== "all" && Arr.isReadonlyArrayEmpty(groupKeys)
		? Effect.void
		: Effect.gen(function* () {
				yield* db.run(
					PG.update(AlertRuleStates)
						.set({ signalSince: null, signalSeverity: null })
						.where(($) => [
							$.orgId.eq(orgId),
							$.ruleId.eq(ruleId),
							groupKeys === "all" ? undefined : $.groupKey.in_(...groupKeys),
						]),
				)
				const woken = yield* db.run(
					PG.update(AlertFlowRuns)
						.set({ nextWakeAt: nowMs })
						.where(($) => [
							$.orgId.eq(orgId),
							$.triggerRuleId.eq(ruleId),
							groupKeys === "all" ? undefined : $.groupKey.in_(...groupKeys),
							$.status.in_("running", "incident_open"),
						])
						.returning("id"),
				)
				yield* completeDeferredForActiveRuns(db, {
					orgId,
					runIds: Arr.map(woken, (row) => row.id),
					deferred: TriggerEndedDeferred,
					exit: Exit.succeed({ endedAtMs: nowMs, note: RULE_CHANGED_RESOLVE_DETAIL }),
					nowMs,
				})
			})
