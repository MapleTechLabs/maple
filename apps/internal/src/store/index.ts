/**
 * The page's read side: a few dozen precomputed rows from D1 turned into the read model.
 * The collector writes these tables; see `summary.ts` for how they are rebuilt.
 */
import { Array as Arr, Clock, Effect, Number as Num, Option, Schema } from "effect"
import {
	FEATURES,
	type FeatureDef,
	type FeatureKey,
	type FeatureOrgsView,
	type FeatureSummary,
	type InventoryView,
	type WindowDays,
	type WindowStats,
	tierOf,
} from "../model.ts"
import { CursorRow, cursorView, laggingThrough, SELECT_CURSORS } from "./cursors.ts"
import { StoreError, d1Batch, decodeRows, rowsAt, statement } from "./d1.ts"
import { dayToMs, fullWeekStarts } from "./days.ts"

export { StoreError } from "./d1.ts"
export { rebuildSummary, RETENTION_DAYS } from "./summary.ts"

/** Hidden key: orgs that sent any data, the denominator for tiers. Not a catalog feature. */
export const ANY_DATA = "_any_data"

const Int = Schema.Number
const NullableInt = Schema.NullOr(Schema.Number)

const SummaryRow = Schema.Struct({
	feature: Schema.String,
	window_days: Int,
	orgs: Int,
	prev_orgs: NullableInt,
	repeat_orgs: Int,
	paying_orgs: Int,
	events: Int,
	end_day: Int,
})
const WeeklyRow = Schema.Struct({ feature: Schema.String, week_start: Int, orgs: Int })
const EverRow = Schema.Struct({ feature: Schema.String, orgs_ever: Int, orgs_first_30d: Int })
const RunRow = Schema.Struct({
	started_at: Int,
	finished_at: NullableInt,
	status: Schema.Literals(["running", "ok", "error"]),
	error: Schema.NullOr(Schema.String),
})
const CountRow = Schema.Struct({ n: Int })

const toMs = (seconds: number): number => Num.multiply(seconds, 1000)

const EMPTY_STATS: WindowStats = { orgs: 0, prevOrgs: 0, repeatOrgs: 0, payingOrgs: 0, events: 0 }

const statsOf = (row: typeof SummaryRow.Type): WindowStats => ({
	orgs: row.orgs,
	prevOrgs: row.prev_orgs,
	repeatOrgs: row.repeat_orgs,
	payingOrgs: row.paying_orgs,
	events: row.events,
})

const windowsFor = (
	rows: ReadonlyArray<typeof SummaryRow.Type>,
	feature: string,
): Readonly<Record<WindowDays, WindowStats>> => {
	const stat = (w: WindowDays) =>
		Option.match(
			Arr.findFirst(rows, (row) => row.feature === feature && row.window_days === w),
			{ onNone: () => EMPTY_STATS, onSome: statsOf },
		)
	return { 7: stat(7), 30: stat(30), 90: stat(90) }
}

/** Build the whole inventory page from D1: one batch of six reads. */
export const readInventory = (db: D1Database): Effect.Effect<InventoryView, StoreError> =>
	Effect.gen(function* () {
		const results = yield* d1Batch(db, "read_inventory", [
			statement(
				"SELECT feature, window_days, orgs, prev_orgs, repeat_orgs, paying_orgs, events, end_day FROM summary",
			),
			statement("SELECT feature, week_start, orgs FROM weekly"),
			statement("SELECT feature, orgs_ever, orgs_first_30d FROM feature_ever"),
			statement(SELECT_CURSORS),
			statement(
				"SELECT started_at, finished_at, status, error FROM collector_runs ORDER BY id DESC LIMIT 1",
			),
			statement("SELECT COUNT(*) AS n FROM org_plan WHERE paying = 1"),
		])
		const summary = yield* decodeRows("read_inventory.summary", SummaryRow, rowsAt(results, 0))
		const weekly = yield* decodeRows("read_inventory.weekly", WeeklyRow, rowsAt(results, 1))
		const ever = yield* decodeRows("read_inventory.ever", EverRow, rowsAt(results, 2))
		const cursorRows = yield* decodeRows("read_inventory.cursor", CursorRow, rowsAt(results, 3))
		const cursors = cursorView(cursorRows)
		const runs = yield* decodeRows("read_inventory.runs", RunRow, rowsAt(results, 4))
		const paying = yield* decodeRows("read_inventory.paying", CountRow, rowsAt(results, 5))
		const generatedAt = yield* Clock.currentTimeMillis

		const activeOrgs = windowsFor(summary, ANY_DATA)
		const endDay = Arr.reduce(summary, Option.none<number>(), (acc, row) =>
			Option.some(
				Option.match(acc, { onNone: () => row.end_day, onSome: (d) => Num.max(d, row.end_day) }),
			),
		)
		const weekStarts = Option.match(endDay, {
			onNone: (): ReadonlyArray<number> => [],
			onSome: fullWeekStarts,
		})

		const featureOf = (def: FeatureDef): FeatureSummary => {
			const windows = windowsFor(summary, def.key)
			const everRow = Arr.findFirst(ever, (row) => row.feature === def.key)
			return {
				def,
				windows,
				weekly: Arr.map(weekStarts, (ws) =>
					Option.match(
						Arr.findFirst(weekly, (row) => row.feature === def.key && row.week_start === ws),
						{ onNone: () => 0, onSome: (row) => row.orgs },
					),
				),
				ever:
					def.source === "postgres"
						? Option.match(everRow, {
								onNone: () => ({ orgs: 0, first30d: 0 }),
								onSome: (row) => ({ orgs: row.orgs_ever, first30d: row.orgs_first_30d }),
							})
						: null,
				tier: tierOf(windows[30], activeOrgs[30].orgs),
				dataThrough: Option.getOrNull(Option.map(laggingThrough(cursors, def.key), toMs)),
			}
		}

		return {
			generatedAt,
			activeOrgs: { 7: activeOrgs[7].orgs, 30: activeOrgs[30].orgs, 90: activeOrgs[90].orgs },
			payingOrgs: Option.match(Arr.head(paying), { onNone: () => 0, onSome: (row) => row.n }),
			features: Arr.map(FEATURES, featureOf),
			collector: {
				collectedThrough: Option.getOrNull(Option.map(cursors.through, toMs)),
				newestThrough: Option.getOrNull(Option.map(cursors.newest, toMs)),
				lastRun: Option.getOrNull(
					Option.map(Arr.head(runs), (run) => ({
						startedAt: run.started_at,
						finishedAt: run.finished_at,
						status: run.status,
						error: run.error,
					})),
				),
			},
		}
	}).pipe(Effect.withSpan("internal.store.read_inventory"))

const OrgRow = Schema.Struct({
	org_id: Schema.String,
	active_days: Int,
	events: Int,
	last_day: Int,
	plan: Schema.NullOr(Schema.String),
	paying: NullableInt,
})

const ORGS_LIMIT = 500

/** Orgs that used one feature in the window, most active days first. `None` for an unknown key. */
export const readFeatureOrgs = (
	db: D1Database,
	key: FeatureKey,
	window: WindowDays,
): Effect.Effect<Option.Option<FeatureOrgsView>, StoreError> =>
	Option.match(
		Arr.findFirst(FEATURES, (def): boolean => def.key === key),
		{
			onNone: () => Effect.succeedNone,
			onSome: (def) => readOrgs(db, def, window),
		},
	)

const ORGS_SQL = `WITH e AS (SELECT MAX(end_day) AS end_day FROM summary)
SELECT u.org_id, COUNT(*) AS active_days, SUM(u.events) AS events, MAX(u.day) AS last_day,
	p.plan AS plan, p.paying AS paying
FROM usage_daily u CROSS JOIN e LEFT JOIN org_plan p ON p.org_id = u.org_id
WHERE u.feature = ?1 AND u.day >= e.end_day - ?2 AND u.day < e.end_day
GROUP BY u.org_id
ORDER BY active_days DESC, events DESC, u.org_id
LIMIT ${ORGS_LIMIT}`

const readOrgs = Effect.fn("internal.store.read_feature_orgs")(function* (
	db: D1Database,
	def: FeatureDef,
	window: WindowDays,
) {
	yield* Effect.annotateCurrentSpan({
		"maple.internal.feature": def.key,
		"maple.internal.window_days": window,
	})
	const results = yield* d1Batch(db, "read_feature_orgs", [statement(ORGS_SQL, def.key, window)])
	const rows = yield* decodeRows("read_feature_orgs", OrgRow, rowsAt(results, 0))
	return Option.some<FeatureOrgsView>({
		def,
		window,
		orgs: Arr.map(rows, (row) => ({
			orgId: row.org_id,
			activeDays: row.active_days,
			events: row.events,
			lastSeen: dayToMs(row.last_day),
			plan: row.plan,
			paying: row.paying === 1,
		})),
	})
})
