// The checks the metrics aggregation laws apply to an observation, kept apart from the warehouse
// so they can be held to account without ClickHouse (metrics-aggregation.oracle-checks.test.ts).
import { Array as Arr, Number as Num, Option, Record as Rec } from "effect"
import { Diff, Oracle } from "@maple/oracle"

export const NEAR = Diff.near(1e-6)

/** Buckets (ISO start) to groups to values; a bucket with no group is left out. */
export type Buckets = Readonly<Record<string, Readonly<Record<string, number>>>>

/** Every bucket the response returned, in order, duplicates included. */
export interface ObservedSeries {
	readonly kind: string
	readonly rows: ReadonlyArray<readonly [string, Readonly<Record<string, number>>]>
}

export interface ObservedBreakdown {
	readonly kind: string
	readonly rows: ReadonlyArray<{ readonly name: string; readonly value: number }>
}

/** The first key returned more than once: a record built from the rows would hide it. */
export const repeated = (label: string, keys: ReadonlyArray<string>): Option.Option<Oracle.Violation> =>
	Option.map(
		Arr.findFirst(keys, (key, i) => keys.indexOf(key) !== i),
		(key) =>
			new Oracle.Violation({
				label,
				path: `.${key}`,
				actual: `returned ${Arr.filter(keys, (k) => k === key).length} times`,
				expected: "returned once",
			}),
	)

/** The buckets holding at least one group, keyed by bucket. */
export const bucketsOf = (rows: ObservedSeries["rows"]): Buckets =>
	Rec.fromEntries(Arr.filter(rows, ([, groups]) => !Rec.isEmptyRecord(groups)))

export const checkSeries = (
	observed: ObservedSeries,
	expected: { readonly kind: string; readonly buckets: Buckets },
): Option.Option<Oracle.Violation> =>
	Oracle.first(
		Oracle.differs("kind", observed.kind, expected.kind),
		repeated(
			"distinct buckets",
			Arr.map(observed.rows, ([bucket]) => bucket),
		),
		Oracle.differs("buckets", bucketsOf(observed.rows), expected.buckets, NEAR),
	)

/** The returned rows are the top ones: no group left out holds more than the lowest returned. */
export const leftOutAbove = (rows: ObservedBreakdown["rows"], groups: Readonly<Record<string, number>>) => {
	const returned = new Set(Arr.map(rows, (row) => row.name))
	const floor = Arr.reduce(rows, Number.POSITIVE_INFINITY, (low, row) => Num.min(low, row.value))
	return Arr.findFirst(
		Rec.toEntries(groups),
		([name, value]) => !returned.has(name) && value > floor && !NEAR(value, floor),
	)
}

export const checkBreakdown = (
	observed: ObservedBreakdown,
	expected: {
		readonly kind: string
		readonly groups: Readonly<Record<string, number>>
		readonly limit: number
	},
): Option.Option<Oracle.Violation> =>
	Oracle.first(
		Oracle.differs("kind", observed.kind, expected.kind),
		repeated(
			"distinct names",
			Arr.map(observed.rows, (row) => row.name),
		),
		Oracle.differs("row count", observed.rows.length, Num.min(expected.limit, Rec.size(expected.groups))),
		Oracle.differs(
			"rows",
			Rec.fromEntries(Arr.map(observed.rows, (row) => [row.name, row.value] as const)),
			Rec.filter(expected.groups, (_, name) => Arr.some(observed.rows, (row) => row.name === name)),
			NEAR,
		),
		Option.map(
			leftOutAbove(observed.rows, expected.groups),
			([name, value]) =>
				new Oracle.Violation({
					label: "left out",
					path: `.${name}`,
					actual: "not returned",
					expected: `returned, at ${value}`,
				}),
		),
	)
