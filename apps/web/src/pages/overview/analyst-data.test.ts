// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DateTime, Number as Num, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { buildErrorsLabFixture } from "../../lab/errors-fixture"
import { NOW } from "../../kit/alert-test-rows"
import { topErrorsOf } from "./analyst-data"

describe("topErrorsOf", () => {
	const issues = Arr.map(buildErrorsLabFixture(NOW).signals, (signal) => signal.issue)
	const counted = (fingerprintHash: string, count: number) => ({
		fingerprintHash,
		errorLabel: "",
		sampleMessage: "",
		count,
		affectedServicesCount: 1,
		firstSeen: DateTime.toDateUtc(DateTime.makeUnsafe(NOW)),
		lastSeen: DateTime.toDateUtc(DateTime.makeUnsafe(NOW)),
	})

	it("ranks issues by their events in the window and leaves out the ones with none", () => {
		const first = Arr.getUnsafe(issues, 0)
		const second = Arr.getUnsafe(issues, 1)
		const top = topErrorsOf(issues, [
			counted(second.fingerprintHash, 40),
			counted(first.fingerprintHash, 7),
		])
		expect(Arr.map(top, (error) => [error.id, error.count])).toEqual([
			[second.id, 40],
			[first.id, 7],
		])
	})

	it("lists five at most", () => {
		const top = topErrorsOf(
			issues,
			Arr.map(issues, (issue, index) => counted(issue.fingerprintHash, index + 1)),
		)
		expect(top).toHaveLength(Num.ReducerMin.combine(5, issues.length))
		expect(Arr.map(top, (error) => error.count)).toEqual(
			Arr.map(top, (_, index) => issues.length - index),
		)
	})
})
