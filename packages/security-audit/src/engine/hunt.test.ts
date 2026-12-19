import { Record as Rec } from "effect"
import { expect, it } from "vitest"
import { plannedUnit } from "../__fixtures__/records"
import { criticLedger } from "./hunt"

it("criticLedger", () => {
	{
		// leaves a new unit's empty and default fields out
		const [unit] = criticLedger([plannedUnit])
		expect
			.soft(Rec.keys(unit ?? {}).sort())
			.toEqual(
				[
					"id",
					"status",
					"canonical_refs",
					"surface",
					"boundary",
					"subsystem",
					"attack_class",
					"starting_paths",
					"ordinary_attack_class_block",
					"selected_companion_blocks",
					"excluded_blocks",
				].sort(),
			)
	}
	{
		// keeps the evidence a covered unit carries and drops its owner and check prose
		const [unit] = criticLedger([
			{
				...plannedUnit,
				status: "candidate",
				agent_id: "hunter-w1-1",
				priority: 2,
				wave: 2,
				reviewed_paths: ["src/routes/keys.ts"],
				local_checks: [
					{
						agent_id: "hunter-w1-1",
						reviewed_paths: ["src/routes/keys.ts"],
						invariant: "roll is scoped to the caller's org",
						method: "source",
						result: "a long account of what the source showed",
						artifact: null,
					},
				],
				result_fingerprints: ["keys/roll-missing-org-scope"],
				not_rechecked: ["keys/roll-missing-org-scope"],
			},
		])
		expect.soft(unit).toMatchObject({
			wave: 2,
			reviewed_paths: ["src/routes/keys.ts"],
			checks: ["roll is scoped to the caller's org"],
			result_fingerprints: ["keys/roll-missing-org-scope"],
			not_rechecked: ["keys/roll-missing-org-scope"],
		})
		expect.soft(unit).not.toHaveProperty("agent_id")
		expect.soft(unit).not.toHaveProperty("priority")
		expect.soft(unit).not.toHaveProperty("coverage_id")
	}
})
