import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { confirmedRecord, needsValidationRecord, plannedUnit } from "../__fixtures__/records"
import type { CoverageUnit } from "../schema"
import { planFromPrior, withOpenFindings } from "./recon"

const covered: CoverageUnit = { ...plannedUnit, status: "covered", reviewed_paths: ["src/routes/keys.ts"] }
const priorWith = (unit: CoverageUnit) => ({
	runId: "run-1",
	sourceRef: "a",
	ledger: [unit],
	findings: [],
	estimates: new Map(),
})
const open = [{ record: confirmedRecord, estimate: null }]
const planned = (unit: CoverageUnit, changed = false) =>
	planFromPrior(withOpenFindings(priorWith(unit), open), () => changed)

describe("withOpenFindings", () => {
	it("has an open finding the prior run never held checked again on the unit that reached its files", () => {
		const plan = planned(covered)
		expect(Arr.map(plan.carried, (c) => c.record.fingerprint)).toEqual([confirmedRecord.fingerprint])
		expect(Arr.map(plan.units, (u) => u.carried_fingerprint)).toEqual([confirmedRecord.fingerprint])
	})

	it("carries again what the prior run was given and ended before checking", () => {
		const plan = planned({
			...plannedUnit,
			starting_paths: ["elsewhere"],
			status: "deferred",
			carried_fingerprint: confirmedRecord.fingerprint,
			unresolved: ["carried_record_not_validated"],
		})
		expect(plan.carried).toHaveLength(1)
	})

	it("has the unit hunted again when the finding's files changed", () => {
		const plan = planned(covered, true)
		expect(plan.carried).toEqual([])
		expect(Arr.map(plan.units, (u) => u.prior_status)).toEqual(["prior_confirmed_changed_source"])
	})

	it("leaves a unit nobody hunted to its hunter", () => {
		const unit: CoverageUnit = { ...plannedUnit, status: "deferred", unresolved: ["budget_exhausted"] }
		expect(withOpenFindings(priorWith(unit), open)).toEqual(priorWith(unit))
		expect(Arr.map(planned(unit).units, (u) => u.prior_status)).toEqual(["prior_deferred"])
	})

	it("keeps the level an open lead was estimated at", () => {
		const prior = withOpenFindings(priorWith(covered), [
			{ record: needsValidationRecord, estimate: "high" },
		])
		expect(prior.estimates?.get(needsValidationRecord.fingerprint)).toBe("high")
	})
})
