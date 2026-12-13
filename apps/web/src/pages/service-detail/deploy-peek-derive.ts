import { floor } from "@maple/math"
import { Number as Num, Array as Arr, Order } from "effect"
import { formatWarehouseDateTime } from "@maple/query-client"
import { type DeployCheck, isErrorRateUp, isP95Up } from "./derive-deploys"
import type { Operation } from "./data"

// Which of the service's operations a deploy moved: each one's before against its after.

/** Below this many calls on either side an operation's change is noise. */
const MIN_OPERATION_SPANS = 20

export type Change = "errors-up" | "slower" | "new" | "few-before" | "faster" | "steady"

export type OperationChange = Readonly<{
	spanName: string
	change: Change
	before: Operation | undefined
	after: Operation
}>

const RANK = {
	"errors-up": 0,
	slower: 1,
	new: 2,
	"few-before": 3,
	faster: 4,
	steady: 5,
} as const satisfies Record<Change, number>

const changeOf = (before: Operation | undefined, after: Operation, isBeforeComplete: boolean): Change => {
	// Missing from a capped before list only means it ranked below the cap: no baseline, not new.
	if (before === undefined) return isBeforeComplete ? "new" : "few-before"
	// It ran before, too rarely to compare: not something the deploy introduced.
	if (before.spanCount < MIN_OPERATION_SPANS) return "few-before"
	if (isErrorRateUp(before.errorRate, after.errorRate)) return "errors-up"
	if (isP95Up(before.p95DurationMs, after.p95DurationMs)) return "slower"
	// The same rule run backwards: a quarter faster and at least 10ms.
	if (isP95Up(after.p95DurationMs, before.p95DurationMs)) return "faster"
	return "steady"
}

/**
 * The after side's busy operations against the same span name before, worst change first, then
 * busiest. An operation that only ran before is left out: the deploy cannot be judged on it.
 */
export const operationChanges = (
	before: ReadonlyArray<Operation>,
	after: ReadonlyArray<Operation>,
	/** The before read's row cap: a full list may have cut off quieter operations. */
	beforeLimit: number,
): ReadonlyArray<OperationChange> => {
	const isBeforeComplete = before.length < beforeLimit
	const beforeByName = new Map(Arr.map(before, (op) => [op.spanName, op] as const))
	const changes = Arr.map(
		Arr.filter(after, (op) => op.spanCount >= MIN_OPERATION_SPANS),
		(op): OperationChange => {
			const prior = beforeByName.get(op.spanName)
			return {
				spanName: op.spanName,
				change: changeOf(prior, op, isBeforeComplete),
				before: prior,
				after: op,
			}
		},
	)
	return Arr.sort(
		changes,
		Order.combine(
			Order.mapInput(Order.Number, (change: OperationChange) => RANK[change.change]),
			Order.flip(Order.mapInput(Order.Number, (change: OperationChange) => change.after.spanCount)),
		),
	)
}

/** The before read's row cap: a full list may have cut off quieter operations. */
export const DEPLOY_OPERATIONS_LIMIT = 50

const MINUTE_MS = 60_000
const MIN_AFTER_SECONDS = 5

/**
 * Seconds of traffic the after side holds: from the deploy's minute to where the read stops, at
 * most the window. A deploy 90 seconds in holds 90, not one floored minute; a few seconds at least.
 */
export const afterSeconds = (
	check: Pick<DeployCheck, "firstSeenMs" | "windowMinutes">,
	dataEndMs: number,
): number => {
	const deployMs = Num.multiply(floor(Num.divideUnsafe(check.firstSeenMs, MINUTE_MS)), MINUTE_MS)
	const covered = Num.subtract(
		Num.ReducerMin.combine(dataEndMs, Num.sum(deployMs, Num.multiply(check.windowMinutes, MINUTE_MS))),
		deployMs,
	)
	return Num.ReducerMax.combine(MIN_AFTER_SECONDS, Num.divideUnsafe(covered, 1000))
}

/** The minutes either side of the deploy, cut at the minute the warehouse placed it in. */
export const sidesOf = (check: Pick<DeployCheck, "firstSeenMs" | "windowMinutes">, dataEndMs: number) => {
	const deployMs = Num.multiply(floor(Num.divideUnsafe(check.firstSeenMs, MINUTE_MS)), MINUTE_MS)
	const windowMs = Num.multiply(check.windowMinutes, MINUTE_MS)
	return {
		before: { startMs: Num.subtract(deployMs, windowMs), endMs: deployMs },
		after: {
			startMs: deployMs,
			endMs: Num.ReducerMax.combine(
				Num.sum(deployMs, MINUTE_MS),
				Num.ReducerMin.combine(Num.sum(deployMs, windowMs), dataEndMs),
			),
		},
	}
}

/** One side's operations read: the deploy's environment, the side's minutes as one bucket. */
export const deploySideInput = (
	serviceName: string,
	check: DeployCheck,
	side: Readonly<{ startMs: number; endMs: number }>,
) => ({
	serviceName,
	startTime: formatWarehouseDateTime(side.startMs),
	endTime: formatWarehouseDateTime(side.endMs),
	environments: check.environment === "" ? undefined : [check.environment],
	bucketSeconds:
		Num.subtract(side.endMs, side.startMs) >= MINUTE_MS
			? Num.divideUnsafe(Num.subtract(side.endMs, side.startMs), 1000)
			: 60,
	limit: DEPLOY_OPERATIONS_LIMIT,
})
