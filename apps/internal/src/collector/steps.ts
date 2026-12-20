/**
 * Cursor stepping. A source moves from its cursor towards the target in bounded steps; each step's
 * rows and its cursor advance go to D1 in one batch, guarded so a step applies exactly once even
 * when two fires overlap.
 */
import { Array as Arr, Clock, Effect, Number as Num, Option, Record as Rec, Ref, String as Str } from "effect"
import { type Statement, StoreError, d1Batch, jsonRowsStatements, statement } from "../store/d1.ts"
import { HOUR_SECONDS } from "../store/days.ts"
import type { Range, UsageRow } from "./sources.ts"

/** Shared per fire: how many Tinybird queries are left, and when to stop starting new steps. */
export interface Budget {
	readonly queries: Ref.Ref<number>
	readonly deadline: number
}

/** Take one query from the budget; false once it is spent or the deadline has passed. */
export const takeQuery = (budget: Budget): Effect.Effect<boolean> =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		now >= budget.deadline
			? Effect.succeed(false)
			: Ref.modify(budget.queries, (left): readonly [boolean, number] =>
					left > 0 ? [true, Num.decrement(left)] : [false, left],
				),
	)

/** Before the deadline, without taking a query (Postgres steps). */
export const beforeDeadline = (budget: Budget): Effect.Effect<boolean> =>
	Effect.map(Clock.currentTimeMillis, (now) => now < budget.deadline)

/** Sum rows that share (feature, org, day), so each key is written once a step. */
export const mergeRows = (rows: ReadonlyArray<UsageRow>): ReadonlyArray<UsageRow> =>
	Arr.map(
		Rec.values(Arr.groupBy(rows, (row) => `${row.feature}\u0000${row.org}\u0000${String(row.day)}`)),
		(group) => ({
			...Arr.headNonEmpty(group),
			events: Arr.reduce(group, 0, (acc, row) => Num.sum(acc, row.events)),
		}),
	)

// Every row rides in one JSON parameter: `WHERE true` keeps SQLite from reading ON CONFLICT as a join.
const UPSERT_SQL = `INSERT INTO usage_daily (feature, org_id, day, events)
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
	json_extract(value, '$[3]')
FROM json_each(?1) WHERE true
ON CONFLICT (feature, org_id, day) DO UPDATE SET events = events + excluded.events`

/**
 * The statements for one step: the cursor guard, one additive upsert per 5,000 rows (so almost
 * always one), the cursor advance. A step is a constant handful of D1 queries.
 */
export const stepStatements = (
	source: string,
	range: Range,
	rows: ReadonlyArray<UsageRow>,
): ReadonlyArray<Statement> => [
	// Fails with a primary key conflict, rolling the batch back, unless the cursor is still at `range.start`.
	statement(
		"INSERT INTO collector_cursor (source, hour) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM collector_cursor WHERE source = ?1 AND hour = ?2)",
		source,
		range.start,
	),
	...jsonRowsStatements(UPSERT_SQL, mergeRows(rows), (row) => [row.feature, row.org, row.day, row.events]),
	statement("UPDATE collector_cursor SET hour = ?2 WHERE source = ?1", source, range.end),
]

/** Apply one step to D1 atomically. */
export const writeStep = (
	db: D1Database,
	source: string,
	range: Range,
	rows: ReadonlyArray<UsageRow>,
): Effect.Effect<void, StoreError> =>
	d1Batch(db, "collector_step", stepStatements(source, range, rows)).pipe(
		Effect.asVoid,
		Effect.mapError((error) =>
			Str.includes("UNIQUE")(error.message)
				? new StoreError({
						operation: error.operation,
						message: `cursor for ${source} moved: another fire may be running`,
						cause: error,
					})
				: error,
		),
		Effect.withSpan("internal.collector.write_step", {
			attributes: {
				"db.system.name": "sqlite",
				"maple.internal.source": source,
				"maple.internal.range.start": range.start,
				"maple.internal.range.end": range.end,
				"maple.internal.rows": rows.length,
			},
		}),
	)

export interface SourceOutcome {
	readonly source: string
	readonly steps: number
	readonly hours: number
	readonly rows: number
	readonly error: Option.Option<string>
}

export interface StepPlan<R> {
	readonly source: string
	readonly from: number
	readonly target: number
	readonly stepSeconds: number
	/** False stops the source before its next step (budget spent, deadline passed). */
	readonly mayStep: Effect.Effect<boolean>
	readonly fetch: (range: Range) => Effect.Effect<ReadonlyArray<UsageRow>, { readonly message: string }, R>
}

/**
 * Walk a source from its cursor to the target. Stops at the first error, which is reported in the
 * outcome rather than failed: other sources keep going.
 */
export const runSteps = <R>(db: D1Database, plan: StepPlan<R>): Effect.Effect<SourceOutcome, never, R> => {
	const loop = (from: number, done: SourceOutcome): Effect.Effect<SourceOutcome, never, R> => {
		if (from >= plan.target) return Effect.succeed(done)
		return Effect.flatMap(plan.mayStep, (may) => {
			if (!may) return Effect.succeed(done)
			const range = { start: from, end: Num.min(Num.sum(from, plan.stepSeconds), plan.target) }
			return plan.fetch(range).pipe(
				Effect.flatMap((rows) => Effect.as(writeStep(db, plan.source, range, rows), rows.length)),
				Effect.matchEffect({
					onFailure: (error) => Effect.succeed({ ...done, error: Option.some(error.message) }),
					onSuccess: (rows) =>
						loop(range.end, {
							...done,
							steps: Num.increment(done.steps),
							hours: Num.sum(
								done.hours,
								Num.divideUnsafe(Num.subtract(range.end, range.start), HOUR_SECONDS),
							),
							rows: Num.sum(done.rows, rows),
						}),
				}),
			)
		})
	}
	return loop(plan.from, { source: plan.source, steps: 0, hours: 0, rows: 0, error: Option.none() })
}
