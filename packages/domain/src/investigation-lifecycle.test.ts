import { Array as Arr, Record as Rec } from "effect"
import { expect, it } from "vitest"
import {
	canRestartInvestigation,
	decideManualStatusChange,
	INVESTIGATION_TRANSITIONS,
} from "./investigation-lifecycle"
import { InvestigationStatus } from "./investigations"

const STATUSES = InvestigationStatus.literals
const settledRun = { failed: false, diagnosed: true, hasReport: true }

const reachable = (start: InvestigationStatus): ReadonlySet<InvestigationStatus> => {
	const seen = new Set<InvestigationStatus>([start])
	const walk = (status: InvestigationStatus): void =>
		Arr.forEach(Rec.values(INVESTIGATION_TRANSITIONS), (transition) => {
			if (!Arr.contains(transition.from, status)) return
			Arr.forEach(transition.to, (next) => {
				if (seen.has(next)) return
				seen.add(next)
				walk(next)
			})
		})
	walk(start)
	return seen
}

it("investigation status machine", () => {
	// reaches every status from a new run, and every status can start a new run
	expect.soft([...reachable("investigating")].sort()).toEqual([...STATUSES].sort())
	Arr.forEach(STATUSES, (status) => expect.soft(reachable(status).has("investigating")).toBe(true))

	// never lets a person move a running investigation by hand
	Arr.forEach(STATUSES, (to) => {
		const decision = decideManualStatusChange({ status: "investigating", ...settledRun }, to)
		expect.soft(decision._tag).toBe(to === "investigating" ? "Unchanged" : "Refused")
	})

	// reopens a resolved run only onto the verdict its run reached
	const cases = [
		{ run: { failed: true, diagnosed: true, hasReport: true }, lands: "failed" },
		{ run: { failed: false, diagnosed: true, hasReport: true }, lands: "diagnosed" },
		{ run: { failed: false, diagnosed: false, hasReport: true }, lands: "inconclusive" },
		{ run: { failed: false, diagnosed: false, hasReport: false }, lands: "failed" },
	] as const
	Arr.forEach(cases, ({ run, lands }) =>
		Arr.forEach(STATUSES, (to) => {
			const decision = decideManualStatusChange({ status: "resolved", ...run }, to)
			const expected = to === "resolved" ? "Unchanged" : to === lands ? "Allowed" : "Refused"
			expect.soft(decision._tag).toBe(expected)
		}),
	)

	// restarts any settled run, and a run whose start never claimed it, but not one in flight
	Arr.forEach(STATUSES, (status) =>
		expect.soft(canRestartInvestigation({ status, startedAt: 1 })).toBe(status !== "investigating"),
	)
	expect.soft(canRestartInvestigation({ status: "investigating", startedAt: null })).toBe(true)
})
