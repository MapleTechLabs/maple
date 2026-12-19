import { describe, expect, it } from "vitest"
import { Option } from "effect"
import { type CostBudgetTier, costBudgetProgress, costBudgetReachedTier } from "./cost-budget"

const at = (iso: string) => Date.parse(iso)

describe("costBudgetReachedTier", () => {
	const tiers: ReadonlyArray<CostBudgetTier> = [
		{ severity: "warning", percent: 100, basis: "forecast" },
		{ severity: "critical", percent: 100, basis: "actual" },
	]
	const progressAt = (spent: number) =>
		costBudgetProgress({ amount: 1000, period: "month" }, at("2026-11-16T00:00:00Z"), [
			{ day: "2026-11-15", cost: spent },
		])

	it("reaches no tier while spend and forecast are under their percents", () => {
		expect(costBudgetReachedTier(progressAt(400), tiers)).toEqual(Option.none())
	})
})
