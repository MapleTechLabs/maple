import { UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { Array as Arr, HashSet, Number as Num, Order } from "effect"

/**
 * A grouped rule that alerts on no data remembers each group it has checked (its state row).
 * A remembered group missing from a check is checked as a window with no data. One left
 * unchecked this long (over the cap, or while the rule did not run) is no longer expected.
 */
export const ABSENT_GROUP_MEMORY_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/** Most absent groups one rule checks per tick, so a wide outage cannot open an incident per series. */
export const MAX_ABSENT_GROUPS_PER_CHECK = 50

export interface RememberedGroup {
	readonly groupKey: string
	/** When the rule last wrote this group's state. */
	readonly lastEvaluatedAt: number | null
	/** Its incident is open, or a flow episode is running for it. */
	readonly firing: boolean
	/** Someone resolved its incident by hand while that incident read no data. */
	readonly retired: boolean
}

export interface AbsentGroupPlan {
	/** Groups to check as a window with no data. */
	readonly check: ReadonlyArray<string>
	/** Groups the rule stops expecting: their state row is dropped. */
	readonly forget: ReadonlyArray<string>
	/** Groups still expected but past the cap: left unchecked this tick, their incidents untouched. */
	readonly deferred: ReadonlyArray<string>
}

// A group not yet firing comes first, so groups that are gone for good cannot hold every
// slot of the cap. By key after that, so the same groups are checked from tick to tick.
const checkOrder: Order.Order<RememberedGroup> = Order.combine(
	Order.mapInput(Order.Boolean, (group: RememberedGroup) => group.firing),
	Order.mapInput(Order.String, (group: RememberedGroup) => group.groupKey),
)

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
		group.retired ||
		group.lastEvaluatedAt === null ||
		Num.subtract(input.nowMs, group.lastEvaluatedAt) > ABSENT_GROUP_MEMORY_MS
	const expected = Arr.sort(
		Arr.filter(absent, (group) => !isDropped(group)),
		checkOrder,
	)
	const [checked, deferred] = Arr.splitAt(expected, MAX_ABSENT_GROUPS_PER_CHECK)
	return {
		check: Arr.map(checked, (group) => group.groupKey),
		// A dropped group that still fires keeps its row: the orphaned-incident pass closes its
		// incident, and the routed pass its flow episode, each with the row it reads.
		forget: Arr.map(
			Arr.filter(absent, (group) => isDropped(group) && !group.firing),
			(group) => group.groupKey,
		),
		deferred: Arr.map(deferred, (group) => group.groupKey),
	}
}
