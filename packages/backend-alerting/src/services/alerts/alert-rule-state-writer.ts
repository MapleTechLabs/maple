/**
 * Hysteresis state persistence for alert rule groups (`alert_rule_states`).
 *
 * `alert_rule_states` is Electric-synced: every write advances the shape log and wakes every
 * connected client's live long-poll. Unchanged-state ticks skip the upsert and only refresh
 * `lastEvaluatedAt` once per `STATE_HEARTBEAT_MS`.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { AlertRuleStates, type AlertRuleStateRow } from "@maple/db/tables"
import { Array as Arr, Effect, Exit, HashMap, Number as Num, Option, Ref, Schema } from "effect"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { StoredAlertRuleRow } from "./AlertRuleModel"
import {
	AlertRuleClaimLostError,
	STATE_HEARTBEAT_MS,
	type RuleClaim,
	type RuleStateWrites,
} from "./alert-service-shared"

export interface RuleStateFields {
	readonly consecutiveBreaches: number
	readonly consecutiveHealthy: number
	readonly historyJson: ReadonlyArray<number>
	readonly lastStatus: string
	readonly lastValue: number | null
	readonly lastSampleCount: number
}

export type StateWriteFn = (db: MapleDb) => Effect.Effect<unknown, MapleDbError>

export interface UpsertAlertRuleStateInput {
	readonly row: StoredAlertRuleRow
	readonly groupKey: string
	readonly timestamp: number
	readonly reportedAt: number | null
	readonly state: AlertRuleStateRow | null | undefined
	readonly fields: RuleStateFields
	readonly mode: "batch" | "now" | "withOpen"
	readonly claim: RuleClaim
	readonly stateWrites: RuleStateWrites
	readonly heldOpenState: Ref.Ref<Option.Option<StateWriteFn>>
	readonly writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"]
}

/**
 * Applies the Electric-sync equality gate and persists (or buffers/holds) the rule group's state
 * row. When the state is unchanged within the heartbeat window, returns the deferred write callback
 * so a subsequent incident resolve can still refresh `lastEvaluatedAt` inside its own transaction.
 */
export const upsertAlertRuleState = Effect.fnUntraced(function* (input: UpsertAlertRuleStateInput) {
	const {
		row,
		groupKey,
		timestamp,
		reportedAt,
		state,
		fields,
		mode,
		claim,
		stateWrites,
		heldOpenState,
		writeUnderClaim,
	} = input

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
	const write: StateWriteFn = (db) =>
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
	if (mode === "batch") {
		yield* Ref.update(stateWrites, (buffer) => ({
			...buffer,
			rows: HashMap.set(buffer.rows, groupKey, stateRow),
		}))
		return undefined
	}
	if (mode === "withOpen") {
		yield* Ref.set(heldOpenState, Option.some(write))
		return undefined
	}
	yield* writeUnderClaim(claim, write)
	return undefined
})

/**
 * Exit finalizer for `heldOpenState`: a group that did not reach its open (quiet, a failed read,
 * a failed open, or the lane's deadline) still keeps its state. Cleanup is uninterruptible and the
 * write fenced, so it cannot land on a newer owner's row. A lost claim writes nothing.
 */
export const flushHeldOpenStateOnExit = <A, E>(
	exit: Exit.Exit<A, E>,
	heldOpenState: Ref.Ref<Option.Option<StateWriteFn>>,
	claim: RuleClaim,
	writeUnderClaim: AlertRuleClaimsApi["writeUnderClaim"],
) =>
	Effect.gen(function* () {
		const held = yield* Ref.getAndSet(heldOpenState, Option.none())
		if (Option.isNone(held)) return
		if (Option.exists(Exit.findErrorOption(exit), Schema.is(AlertRuleClaimLostError))) return
		const writeState = writeUnderClaim(claim, held.value)
		// After a failure or interruption the group keeps that outcome; this one is only logged.
		yield* Exit.isSuccess(exit)
			? writeState
			: writeState.pipe(Effect.ignore({ log: "Warn", message: "Failed to write alert rule state" }))
	})
