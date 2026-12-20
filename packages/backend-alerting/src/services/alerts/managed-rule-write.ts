import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertDestinations, AlertRuleClaims, AlertRules } from "@maple/db/tables"
import { AlertThresholds, type AlertSeverity, type ManagedSignalType } from "@maple/domain/http"
import type { AlertDestinationId, AlertRuleId, OrgId, UserId } from "@maple/primitives"
import { Number as Num, Array as Arr, Effect, Option, Schema } from "effect"

export const missingDestination = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	ids: ReadonlyArray<AlertDestinationId>,
) {
	if (ids.length === 0) return Option.none<AlertDestinationId>()
	const rows = yield* db.run(
		PG.from(AlertDestinations)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.id.in_(...ids)]),
	)
	const known = new Set(Arr.map(rows, (row) => row.id))
	return Arr.findFirst(ids, (id) => !known.has(id))
})

type ManagedRuleFields = Omit<
	PG.InsertRowOf<typeof AlertRules>,
	| "id"
	| "orgId"
	| "createdAt"
	| "createdBy"
	| "updatedAt"
	| "updatedBy"
	| "lastScheduledAt"
	| "destinationIdsJson"
	| "signalType"
> & {
	readonly name: string
	readonly signalType: ManagedSignalType
	readonly destinationIdsJson: ReadonlyArray<AlertDestinationId>
}

interface ManagedRuleWrite {
	readonly orgId: OrgId
	readonly id: AlertRuleId
	readonly fields: ManagedRuleFields
	readonly actor: UserId
	readonly now: number
	readonly operation: "insert" | "update"
}

/** Run in the owner's transaction under lockOrgAlertRules, shared with destination deletion. */
export const makeManagedRuleWriter = <E>(
	invalid: (message: string) => E,
	nameConflict: (name: string) => string,
) =>
	Effect.fnUntraced(function* (
		db: MapleDb,
		{ orgId, id, fields, actor, now, operation }: ManagedRuleWrite,
	) {
		const missing = yield* missingDestination(db, orgId, fields.destinationIdsJson)
		if (Option.isSome(missing))
			return yield* Effect.fail(invalid(`Unknown alert destination ${missing.value}`))

		// Read the current version alongside any name conflict. Two edits can share a millisecond
		// or reach the lock in reverse clock order. A reclaimed snapshot must still lose its fence.
		const rows = yield* db.run(
			PG.from(AlertRules)
				.select("id", "updatedAt", "signalType")
				.where(($) => [$.orgId.eq(orgId), $.name.eq(fields.name).or($.id.eq(id))]),
		)
		if (Arr.some(rows, (row) => row.id !== id))
			return yield* Effect.fail(invalid(nameConflict(fields.name)))
		if (operation === "insert") {
			yield* db.run(
				PG.insertInto(AlertRules).values({
					...fields,
					id,
					orgId,
					lastScheduledAt: null,
					createdAt: now,
					updatedAt: now,
					createdBy: actor,
					updatedBy: actor,
				}),
			)
			return
		}
		const current = rows[0]
		if (current === undefined || current.signalType !== fields.signalType)
			return yield* Effect.fail(invalid("The backing alert rule could not be found"))
		const updatedAt = Num.ReducerMax.combine(now, Num.increment(current.updatedAt))
		// Match the scheduler's lock order. An observation made before this edit cannot commit.
		yield* db.run(PG.deleteFrom(AlertRuleClaims).where(($) => [$.orgId.eq(orgId), $.ruleId.eq(id)]))
		yield* db.run(
			PG.update(AlertRules)
				.set({ ...fields, updatedAt, updatedBy: actor })
				.where(($) => [$.orgId.eq(orgId), $.id.eq(id)]),
		)
	})

const decodeThresholds = Schema.decodeUnknownOption(AlertThresholds)

/** Lock the rule before merging display values to preserve concurrent tier routing edits. */
export const resyncBurnRule = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	ruleId: AlertRuleId,
	expected: {
		readonly threshold: number
		readonly windowMinutes: number
		readonly valueOf: (severity: AlertSeverity) => number
	},
) {
	const rows = yield* db.run(
		PG.from(AlertRules)
			.select("thresholdsJson")
			.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId), $.signalType.eq("slo_burn_rate")])
			.forUpdate(),
	)
	const stored = Option.getOrNull(decodeThresholds(rows[0]?.thresholdsJson))
	if (stored === null) return
	// `updatedAt` stays: this changes what is displayed, not what the rule is.
	yield* db.run(
		PG.update(AlertRules)
			.set({
				thresholdsJson: Arr.map(stored, (tier) => ({
					...tier,
					value: expected.valueOf(tier.severity),
				})),
				threshold: expected.threshold,
				windowMinutes: expected.windowMinutes,
			})
			.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)]),
	)
})
