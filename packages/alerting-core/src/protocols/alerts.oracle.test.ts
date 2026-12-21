import { describe, expect, it } from "@effect/vitest"
import { Oracle } from "@maple/oracle"
import { Array as Arr, Record as Rec, type Schema } from "effect"
import { allClearCases } from "./all-clear.oracle-model"
import { leaseCases } from "./delivery-lease.oracle-model"
import { flowCases } from "./flow-run.oracle-model"
import type { Scenario } from "./scenario"

const check = <S extends Schema.Json>(name: string, cases: Record<string, Scenario<S>>) =>
	describe(name, () => {
		for (const [id, { model, invariants, expected }] of Rec.toEntries(cases)) {
			// Exhaustive and CPU-bound: StalledMarkKeyed's 41,712 states take 1s locally, past 5s on CI.
			it(
				id,
				() => {
					const result = Oracle.explore(model, invariants)
					if ("states" in expected) {
						expect(result).toEqual({ _tag: "Passed", ...expected })
						return
					}
					expect(result).toMatchObject({ _tag: "Violated", invariant: expected.invariant })
					if (result._tag === "Violated") {
						const actions = Arr.map(Arr.drop(result.trace, 1), (step) => step.action)
						expect(Arr.join(actions, " ")).toBe(expected.actions)
					}
				},
				30_000,
			)
		}
	})

check("AlertAllClear", allClearCases)
check("AlertDeliveryLease", leaseCases)
check("AlertFlowRun", flowCases)

// `terminal` keeps a lost transition visible: without Tick, a run stops before its clock bound.
const withoutTick = <S extends Schema.Json>(model: Oracle.Model<S>): Oracle.Model<S> => ({
	...model,
	next: (s) => Arr.filter(Arr.fromIterable(model.next(s)), ([action]) => action !== "Tick"),
})
describe("dropped transitions", () => {
	it("AlertDeliveryLease deadlocks without Tick", () => {
		const { model, invariants } = leaseCases.Shipped
		expect(Oracle.explore(withoutTick(model), invariants)).toMatchObject({ _tag: "Deadlock" })
	})
	it("AlertFlowRun deadlocks without Tick", () => {
		const { model, invariants } = flowCases.Shipped
		expect(Oracle.explore(withoutTick(model), invariants)).toMatchObject({ _tag: "Deadlock" })
	})
})
