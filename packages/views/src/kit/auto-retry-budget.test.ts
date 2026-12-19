import { expect, test } from "vitest"
import {
	delayFor,
	isExhausted,
	postponed,
	probed,
	RESUME_WINDOW_MS,
	resume,
	type RetryBudget,
} from "./auto-retry-budget"
import { Array as Arr } from "effect"

const MID = 0.5

/** Every timed probe of one outage, remounting after each like a retry that fails again. */
const outage = (start: number): ReadonlyArray<number> => {
	const step = (budget: RetryBudget, fired: ReadonlyArray<number>): ReadonlyArray<number> =>
		isExhausted(budget)
			? fired
			: step(resume(probed(budget, budget.nextAt, MID), budget.nextAt + 50, MID), [
					...fired,
					budget.nextAt,
				])
	return step(resume(undefined, start, MID), [])
}

test("auto-retry budget", () => {
	{
		// a remount after each failed retry still backs off and stops
		const fired = outage(0)
		const gaps = Arr.map(fired, (at, index) => at - (fired[index - 1] ?? 0))
		expect.soft(gaps).toEqual([5_000, 10_000, 20_000, 30_000, 30_000, 30_000])
	}
	{
		// a hidden tab waits another step without spending an attempt
		const budget = resume(undefined, 0, MID)
		const waited = postponed(budget, budget.nextAt, MID)
		expect.soft(waited.attempt).toBe(0)
		expect.soft(waited.nextAt).toBe(budget.nextAt + 5_000)
	}
	{
		// a failure after a quiet spell starts a fresh budget
		const spent = probed(probed(resume(undefined, 0, MID), 5_000, MID), 15_000, MID)
		expect.soft(resume(spent, 15_000 + RESUME_WINDOW_MS - 1, MID).attempt).toBe(2)
		expect.soft(resume(spent, 15_000 + RESUME_WINDOW_MS, MID).attempt).toBe(0)
	}
	{
		// manual retries after the last probe do not keep a spent budget alive
		const spent = Arr.reduce(Arr.range(1, 6), resume(undefined, 0, MID), (budget: RetryBudget) =>
			probed(budget, budget.nextAt, MID),
		)
		const lastProbe = spent.touchedAt
		const remounted = Arr.reduce([10_000, 30_000, 50_000], spent, (budget, offset) =>
			resume(budget, lastProbe + offset, MID),
		)
		expect.soft(isExhausted(remounted)).toBe(true)
		expect.soft(isExhausted(resume(remounted, lastProbe + RESUME_WINDOW_MS, MID))).toBe(false)
	}

	// jitter stays within ten percent of the step
	expect.soft(delayFor(1, 0)).toBe(9_000)
	expect.soft(delayFor(1, 0.999)).toBeLessThan(11_000)
})
