import { describe, expect, it } from "vitest"
import {
	attainmentMatches,
	checkStateAfter,
	checkSummary,
	dayCheckOf,
	hourMatches,
	numbersMatch,
} from "./check"
import type { MigrationCheckPart } from "./model"

it.each([
	[42, 40, true],
	[42, 36, false],
	[1000, 1100, true],
	[1000, 1101, false],
	[0.5, 0.56, false],
	[3, null, false],
	[null, null, true],
])("a single hour allows more: %s and %s", (expected, actual, matches) => {
	expect(hourMatches(expected, actual)).toBe(matches)
})

describe("numbersMatch", () => {
	it.each([
		[null, null, true],
		[null, 0, false],
		[0, null, false],
		[0, 0, true],
		// Within 5 percent, both ways.
		[1000, 1050, true],
		[1000, 950, true],
		[1000, 1051, false],
		[1000, 949, false],
		[0.3, 0.315, true],
		[0.3, 0.285, true],
		[0.3, 0.3151, false],
		[-100, -104, true],
		[-100, 100, false],
		// Counts below 20 may be one apart.
		[0, 1, true],
		[3, 4, true],
		[3, 5, false],
		[19, 20, true],
		[20, 21, true],
		[20, 22, false],
		// A small number that is no count may not.
		[0.4, 1.2, false],
		[0.42, 0.43, true],
		[0, 0.5, false],
	])("%s and %s: %s", (expected, actual, matches) => {
		expect(numbersMatch(expected, actual)).toBe(matches)
	})
})

it.each([
	[99.9, 99.8, true],
	[99.9, 99.79, false],
	[99.9, 95, false],
	[null, null, true],
	[99.9, null, false],
])("an attainment of %s and %s: %s", (expected, actual, matches) => {
	expect(attainmentMatches(expected, actual)).toBe(matches)
})

const part = (over: Partial<MigrationCheckPart> = {}): MigrationCheckPart => ({
	name: "Requests",
	expected: 100,
	actual: 100,
	unit: null,
	matches: true,
	note: null,
	...over,
})
const differing = part({ actual: 200, matches: false })

it("says in a line what came out", () => {
	expect(checkSummary("dashboard", [part(), differing, differing])).toBe("2 of 3 widgets differ")
	expect(checkSummary("dashboard", [part(), differing])).toBe("1 of 2 widgets differs")
	expect(checkSummary("dashboard", [part(), part()])).toBe("All 2 widgets match")
	expect(checkSummary("dashboard", [differing])).toBe("Its widget differs")
	expect(checkSummary("dashboard", [])).toBe("Only text, so there is nothing to compare")
	expect(checkSummary("alert", [part({ name: "fired" })])).toBe("The same as in the old tool")
	const small = part({ name: "last_value", expected: 0.00001, actual: 0.0000234567, matches: false })
	expect(checkSummary("alert", [small])).toBe("Last value: 0.00001 in the old tool, 0.0000235 in Maple")
	expect(checkSummary("alert", [part({ name: "fired", expected: 1, actual: 6, matches: false })])).toBe(
		"Times fired: 1 in the old tool, 6 in Maple",
	)
	expect(checkSummary("slo", [part({ actual: null, matches: false, note: "No traffic" })])).toBe(
		"No traffic",
	)
})

describe("checkStateAfter", () => {
	const check = {
		expected: 100,
		actual: 200,
		summary: null,
		note: null,
		parts: [differing],
		fromMs: 0,
		toMs: 1,
		checkedAt: 2,
	}

	it("matches only when every part does", () => {
		expect(checkStateAfter({ checkState: "unchecked", check: null }, [part(), part()])).toBe("matches")
		expect(checkStateAfter({ checkState: "matches", check: null }, [part(), differing])).toBe("differs")
	})

	it("keeps an accepted difference while its numbers are the same", () => {
		const accepted = { checkState: "accepted", check } as const
		expect(checkStateAfter(accepted, [differing])).toBe("accepted")
		expect(checkStateAfter(accepted, [{ ...differing, actual: 201 }])).toBe("differs")
		expect(checkStateAfter(accepted, [{ ...differing, unit: "duration_s" }])).toBe("differs")
		expect(checkStateAfter(accepted, [differing, part()])).toBe("differs")
		// The same numbers, but one of them no longer counts as a match.
		const both = { checkState: "accepted", check: { ...check, parts: [differing, part()] } } as const
		expect(checkStateAfter(both, [differing, { ...part(), matches: false }])).toBe("differs")
		expect(checkStateAfter(accepted, [part()])).toBe("matches")

		const noData = part({ actual: null, matches: false })
		const withoutData = { checkState: "accepted", check: { ...check, parts: [noData] } } as const
		expect(checkStateAfter(withoutData, [noData])).toBe("accepted")
		expect(checkStateAfter(withoutData, [{ ...noData, note: "Maple ran out of time" }])).toBe("differs")
	})
})

it("a day matches when all of it was sent and is in Maple", () => {
	const day = {
		uploaded: true,
		source_records: 1000,
		uploaded_records: 1000,
		imported_records: 900,
		refused_records: 0,
		maple_records: 900,
	}
	expect(dayCheckOf(day)).toBe("matches")
	expect(dayCheckOf({ ...day, source_records: null })).toBe("matches")
	expect(dayCheckOf({ ...day, uploaded_records: 500 })).toBe("differs")
	expect(dayCheckOf({ ...day, maple_records: 500 })).toBe("differs")
	expect(dayCheckOf({ ...day, refused_records: 100 })).toBe("differs")
	const single = { ...day, source_records: 1, uploaded_records: 1, imported_records: 1 }
	expect(dayCheckOf({ ...single, maple_records: 1 })).toBe("matches")
	expect(dayCheckOf({ ...single, maple_records: 0 })).toBe("differs")
	expect(dayCheckOf({ ...single, imported_records: 0, maple_records: 0 })).toBe("matches")
	expect(dayCheckOf({ ...day, maple_records: null })).toBe("open")
	expect(dayCheckOf({ ...day, uploaded: false })).toBe("open")
})
