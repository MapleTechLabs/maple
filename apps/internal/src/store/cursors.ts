/**
 * Which collector sources count towards "collected through". A source far behind the most advanced
 * one (new, backfilling or failing every fire) is left out, so it cannot hold every feature back,
 * and its features are reported as catching up instead.
 */
import { Array as Arr, Number as Num, Option, Schema, String as Str } from "effect"
import { DAY_SECONDS } from "./days.ts"

/** A source more than this behind the most advanced one is lagging. */
export const LAG_LIMIT_SECONDS = Num.multiply(2, DAY_SECONDS)

export const CursorRow = Schema.Struct({
	source: Schema.String,
	hour: Schema.Number,
	features: Schema.String,
})
export type CursorRow = typeof CursorRow.Type

export const SELECT_CURSORS = "SELECT source, hour, features FROM collector_cursor"

export const featuresOf = (row: CursorRow): ReadonlyArray<string> =>
	Arr.filter(Str.split(",")(row.features), Str.isNonEmpty)

export interface CursorView {
	/** The slowest current source's hour (unix seconds); `None` without cursors. */
	readonly through: Option.Option<number>
	/** The most advanced source's hour. */
	readonly newest: Option.Option<number>
	/** Sources more than {@link LAG_LIMIT_SECONDS} behind the newest. */
	readonly lagging: ReadonlyArray<CursorRow>
}

export const cursorView = (rows: ReadonlyArray<CursorRow>): CursorView =>
	Arr.match(rows, {
		onEmpty: () => ({ through: Option.none(), newest: Option.none(), lagging: [] }),
		onNonEmpty: (all) => {
			const newest = Num.ReducerMax.combineAll(Arr.map(all, (row) => row.hour))
			const limit = Num.subtract(newest, LAG_LIMIT_SECONDS)
			const current = Arr.filter(all, (row) => row.hour >= limit)
			const lagging = Arr.filter(all, (row) => row.hour < limit)
			return {
				through: Option.some(Num.ReducerMin.combineAll(Arr.map(current, (row) => row.hour))),
				newest: Option.some(newest),
				lagging,
			}
		},
	})

/** The hour a lagging feature's data reaches, the slowest of its lagging sources; `None` when current. */
export const laggingThrough = (view: CursorView, feature: string): Option.Option<number> =>
	Arr.match(
		Arr.filter(view.lagging, (row) => Arr.contains(featuresOf(row), feature)),
		{
			onEmpty: () => Option.none(),
			onNonEmpty: (rows) => Option.some(Num.ReducerMin.combineAll(Arr.map(rows, (row) => row.hour))),
		},
	)
