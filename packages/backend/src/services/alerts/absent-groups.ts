import { UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { Array as Arr, HashSet, Number as Num, Order } from "effect"

/**
 * A grouped rule that alerts on no data remembers each group it has checked (its state row).
 * A remembered group missing from a check is checked as a window with no data. One that no
 * check has read data for in this long is no longer expected, and its incident closes itself.
 */
export const ABSENT_GROUP_MEMORY_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/**
 * A firing group expires on the memory alone only if a check wrote its state this recently.
 * After a longer gap (failing checks, a group past the cap) nothing proves it stayed silent.
 */
export const ABSENT_CHECK_FRESH_MS = Num.multiply(2, 3_600_000)

/** Most absent groups one rule checks per tick, so a wide outage cannot open an incident per series. */
export const MAX_ABSENT_GROUPS_PER_CHECK = 50

export interface RememberedGroup {
	readonly groupKey: string
	/** When a check last read data for this group. Null on a row from before that was recorded. */
	readonly lastReportedAt: number | null
	/** When the rule last wrote this group's state: empty-window checks refresh it too. */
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
	/** Firing groups silent past the memory: their incident or flow episode closes itself. */
	readonly expired: ReadonlyArray<string>
}

/**
 * When the group's silence began. A row from before `lastReportedAt` falls back to its last
 * state write, which empty-window checks keep fresh: such a group expires only once unchecked.
 */
const silentSince = (group: RememberedGroup): number | null => group.lastReportedAt ?? group.lastEvaluatedAt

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
	const outOfMemory = (group: RememberedGroup) => {
		const since = silentSince(group)
		return since === null || Num.subtract(input.nowMs, since) > ABSENT_GROUP_MEMORY_MS
	}
	const isDropped = (group: RememberedGroup) => group.retired || outOfMemory(group)
	const watched = (group: RememberedGroup) =>
		group.lastEvaluatedAt !== null &&
		Num.subtract(input.nowMs, group.lastEvaluatedAt) <= ABSENT_CHECK_FRESH_MS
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
		// Only with a recorded last report and a recent check: otherwise the orphaned-incident
		// pass asks the telemetry, as it does for any group that left the results.
		expired: Arr.map(
			Arr.filter(
				absent,
				(group) =>
					group.firing && group.lastReportedAt !== null && outOfMemory(group) && watched(group),
			),
			(group) => group.groupKey,
		),
	}
}
