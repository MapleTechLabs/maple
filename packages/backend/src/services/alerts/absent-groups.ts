import { UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { Array as Arr, HashSet, Order } from "effect"

/**
 * A grouped rule that alerts on no data remembers each group it has checked (its state row).
 * A remembered group missing from a check is checked as a window with no data. One left
 * unchecked this long is no longer expected.
 */
export const ABSENT_GROUP_MEMORY_MS = 24 * 60 * 60_000

/** Most absent groups one rule checks per tick, so a wide outage cannot open an incident per series. */
export const MAX_ABSENT_GROUPS_PER_CHECK = 50

export interface RememberedGroup {
	readonly groupKey: string
	/** When the rule last wrote this group's state. */
	readonly lastEvaluatedAt: number | null
	/** Its incident is open, or a flow episode is running for it. */
	readonly firing: boolean
	/** Someone resolved its incident by hand while it still breached. */
	readonly resolvedByHand: boolean
}

export interface AbsentGroupPlan {
	/** Groups to check as a window with no data. */
	readonly check: ReadonlyArray<string>
	/** Groups the rule stops expecting: their state row is dropped. */
	readonly forget: ReadonlyArray<string>
	/** Absent groups left unchecked this tick because the rule is over its cap. */
	readonly overCap: number
}

/** Sorts a rule's remembered groups that this check did not report into checked and forgotten. */
export const planAbsentGroups = (input: {
	readonly remembered: ReadonlyArray<RememberedGroup>
	readonly reported: HashSet.HashSet<string>
	readonly excluded: HashSet.HashSet<string>
	readonly nowMs: number
}): AbsentGroupPlan => {
	const absent = Arr.filter(
		input.remembered,
		(group) =>
			// The ungrouped row only ever holds the rule's own evaluation error.
			group.groupKey !== UNGROUPED_GROUP_KEY &&
			!HashSet.has(input.reported, group.groupKey) &&
			!HashSet.has(input.excluded, group.groupKey),
	)
	const isDropped = (group: RememberedGroup) =>
		group.resolvedByHand ||
		group.lastEvaluatedAt === null ||
		input.nowMs - group.lastEvaluatedAt > ABSENT_GROUP_MEMORY_MS
	// Sorted, so the same groups stay under the cap from one check to the next.
	const expected = Arr.sort(
		Arr.map(
			Arr.filter(absent, (group) => !isDropped(group)),
			(group) => group.groupKey,
		),
		Order.String,
	)
	return {
		check: Arr.take(expected, MAX_ABSENT_GROUPS_PER_CHECK),
		// A stale group whose incident is still open is left to the orphaned-incident pass,
		// which closes the incident and drops the row together.
		forget: Arr.map(
			Arr.filter(absent, (group) => isDropped(group) && (group.resolvedByHand || !group.firing)),
			(group) => group.groupKey,
		),
		overCap: Math.max(0, expected.length - MAX_ABSENT_GROUPS_PER_CHECK),
	}
}
