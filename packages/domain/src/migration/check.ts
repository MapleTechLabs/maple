// Whether Maple shows the same as the old tool. The agent only hands in the old tool's numbers: these
// functions decide, for the MCP tools and the page alike.

import { Array as Arr, Number as Num, Option, Record as Rec } from "effect"
import type { MigrationCheckPart, MigrationCheckState, MigrationItemCheck, MigrationItemKind } from "./model"

export const MATCH_RULE =
	"Numbers match within 5 percent, and whole numbers below 20 within 1. An SLO's attainment matches within 0.1 points. No data matches no data."

const distance = (left: number, right: number): number => {
	const difference = Num.subtract(left, right)
	return difference < 0 ? -difference : difference
}

export const numbersMatch = (expected: number | null, actual: number | null): boolean => {
	if (expected === null || actual === null) return expected === actual
	const difference = distance(actual, expected)
	if (
		Number.isInteger(expected) &&
		Number.isInteger(actual) &&
		distance(expected, 0) < 20 &&
		difference <= 1
	) {
		return true
	}
	// A bit more than 5 percent: 0.315 is exactly that above 0.3, but not in binary.
	return difference <= Num.multiply(0.050000001, distance(expected, 0))
}

/** For a single hour: late records and the edges of the hour weigh more there than over days. */
export const hourMatches = (expected: number | null, actual: number | null): boolean => {
	if (expected === null || actual === null) return numbersMatch(expected, actual)
	const difference = distance(actual, expected)
	return (
		(Number.isInteger(expected) &&
			Number.isInteger(actual) &&
			distance(expected, 0) < 100 &&
			difference <= 5) ||
		difference <= Num.multiply(0.100000001, distance(expected, 0))
	)
}

/** 99.9% and 95% are close as numbers and far apart as attainment. */
export const attainmentMatches = (expected: number | null, actual: number | null): boolean =>
	expected === null || actual === null
		? expected === actual
		: Num.round(distance(actual, expected), 6) <= 0.1

/** A small number keeps its digits: two that differ must not both read as 0. */
export const plainNumber = (value: number | null): string =>
	value === null
		? "no data"
		: `${value !== 0 && distance(value, 0) < 0.01 ? Number(value.toPrecision(3)) : Num.round(value, 4)}`

const PART_LABELS = {
	fired: "Times fired",
	last_value: "Last value",
	attainment: "Attainment",
	interval_seconds: "Time between checks",
} as const

/** A part's name for a person. A dashboard's parts are its widgets, named by their titles. */
export const partLabel = (kind: MigrationItemKind, name: string): string =>
	kind === "dashboard" ? name : Option.getOrElse(Rec.get<string, string>(PART_LABELS, name), () => name)

/** What came out, as one line a person can read. */
export const checkSummary = (kind: MigrationItemKind, parts: ReadonlyArray<MigrationCheckPart>): string => {
	const differing = Arr.filter(parts, (part) => !part.matches)
	const first = differing[0]
	if (kind === "dashboard") {
		if (parts.length === 0) return "Only text, so there is nothing to compare"
		if (parts.length === 1) return first === undefined ? "Its widget matches" : "Its widget differs"
		return first === undefined
			? `All ${parts.length} widgets match`
			: `${differing.length} of ${parts.length} widgets ${differing.length === 1 ? "differs" : "differ"}`
	}
	if (first === undefined) return "The same as in the old tool"
	return first.actual === null && first.note !== null
		? first.note
		: `${partLabel(kind, first.name)}: ${plainNumber(first.expected)} in the old tool, ${plainNumber(first.actual)} in Maple`
}

const sameNumbers = (before: ReadonlyArray<MigrationCheckPart>, now: ReadonlyArray<MigrationCheckPart>) =>
	before.length === now.length &&
	Arr.every(
		Arr.zip(before, now),
		([old, part]) =>
			old.name === part.name &&
			old.expected === part.expected &&
			old.actual === part.actual &&
			old.unit === part.unit &&
			old.matches === part.matches &&
			// Without a number the note says why there is none.
			(part.actual !== null || old.note === part.note),
	)

/** An accepted difference stays accepted only while it is that very difference. */
export const checkStateAfter = (
	before: { readonly checkState: MigrationCheckState; readonly check: MigrationItemCheck | null },
	parts: ReadonlyArray<MigrationCheckPart>,
): MigrationCheckState => {
	if (Arr.every(parts, (part) => part.matches)) return "matches"
	return before.checkState === "accepted" && before.check !== null && sameNumbers(before.check.parts, parts)
		? "accepted"
		: "differs"
}

/** `open`: not everything of the day is counted yet. */
export type MigrationDayCheck = "matches" | "differs" | "open"

/**
 * A day matches when what was sent is what the old tool counts, and what was imported is what Maple has,
 * both by `MATCH_RULE`: old tools often only estimate. Records Maple could not read always differ, and so
 * does a day of which Maple shows nothing, however few its records are.
 */
export const dayCheckOf = (day: {
	readonly uploaded: boolean
	readonly source_records: number | null
	readonly uploaded_records: number
	readonly imported_records: number
	readonly refused_records: number
	readonly maple_records: number | null
}): MigrationDayCheck => {
	if (!day.uploaded || day.maple_records === null) return "open"
	return day.refused_records === 0 &&
		(day.source_records === null || numbersMatch(day.source_records, day.uploaded_records)) &&
		(day.imported_records === 0 || day.maple_records > 0) &&
		numbersMatch(day.imported_records, day.maple_records)
		? "matches"
		: "differs"
}
