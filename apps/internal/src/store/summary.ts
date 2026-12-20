/**
 * Rebuild the precomputed `summary` and `weekly` tables from `usage_daily`, and prune old days,
 * in one D1 batch. Windows end at `endDay` (exclusive), the last fully collected day.
 */
import { Array as Arr, Effect, Number as Num } from "effect"
import { WINDOWS } from "../model.ts"
import { type StoreError, d1Batch, statement } from "./d1.ts"
import { fullWeekStarts } from "./days.ts"

/** Days of `usage_daily` kept: the 90-day window and the 90 days before it, with slack. */
export const RETENTION_DAYS = 200

const windowValues = Arr.join(
	Arr.map(WINDOWS, (w) => `(${w})`),
	", ",
)

// ?1 is the exclusive end day. Orgs and events per org come from the window; prev from the window before,
// NULL when the feature's first collected day falls inside it (short source retention or a new feature).
const SUMMARY_SQL = `WITH w(window_days) AS (VALUES ${windowValues}),
per_org AS (
	SELECT u.feature, w.window_days, u.org_id, COUNT(*) AS days, SUM(u.events) AS events
	FROM usage_daily u JOIN w ON u.day >= ?1 - w.window_days AND u.day < ?1
	GROUP BY u.feature, w.window_days, u.org_id
),
cur AS (
	SELECT p.feature, p.window_days, COUNT(*) AS orgs,
		SUM(CASE WHEN p.days >= 3 THEN 1 ELSE 0 END) AS repeat_orgs,
		SUM(CASE WHEN op.paying = 1 THEN 1 ELSE 0 END) AS paying_orgs,
		SUM(p.events) AS events
	FROM per_org p LEFT JOIN org_plan op ON op.org_id = p.org_id
	GROUP BY p.feature, p.window_days
),
prev AS (
	SELECT u.feature, w.window_days, COUNT(DISTINCT u.org_id) AS orgs
	FROM usage_daily u JOIN w ON u.day >= ?1 - 2 * w.window_days AND u.day < ?1 - w.window_days
	GROUP BY u.feature, w.window_days
),
first AS (SELECT feature, MIN(day) AS first_day FROM usage_daily GROUP BY feature),
keys AS (SELECT feature, window_days FROM cur UNION SELECT feature, window_days FROM prev)
INSERT INTO summary (feature, window_days, orgs, prev_orgs, repeat_orgs, paying_orgs, events, end_day)
SELECT k.feature, k.window_days, COALESCE(c.orgs, 0),
	CASE WHEN f.first_day > ?1 - 2 * k.window_days THEN NULL ELSE COALESCE(pr.orgs, 0) END,
	COALESCE(c.repeat_orgs, 0),
	COALESCE(c.paying_orgs, 0), COALESCE(c.events, 0), ?1
FROM keys k
LEFT JOIN cur c ON c.feature = k.feature AND c.window_days = k.window_days
LEFT JOIN prev pr ON pr.feature = k.feature AND pr.window_days = k.window_days
LEFT JOIN first f ON f.feature = k.feature`

// ?1 is the first week's start; each week is seven days from there.
const weeklySql = (weeks: number) => `WITH RECURSIVE wk(n, ws) AS (
	SELECT 1, ?1 UNION ALL SELECT n + 1, ws + 7 FROM wk WHERE n < ${weeks}
)
INSERT INTO weekly (feature, week_start, orgs)
SELECT u.feature, wk.ws, COUNT(DISTINCT u.org_id)
FROM usage_daily u JOIN wk ON u.day >= wk.ws AND u.day < wk.ws + 7
GROUP BY u.feature, wk.ws`

/** Replace `summary` and `weekly` for windows ending at `endDay`, and drop days past retention. */
export const rebuildSummary = (db: D1Database, endDay: number): Effect.Effect<void, StoreError> => {
	const weeks = fullWeekStarts(endDay)
	const firstWeek = Arr.match(weeks, { onEmpty: () => endDay, onNonEmpty: Arr.headNonEmpty })
	return d1Batch(db, "rebuild_summary", [
		statement("DELETE FROM usage_daily WHERE day < ?1", Num.subtract(endDay, RETENTION_DAYS)),
		statement("DELETE FROM summary"),
		statement(SUMMARY_SQL, endDay),
		statement("DELETE FROM weekly"),
		statement(weeklySql(weeks.length), firstWeek),
	]).pipe(
		Effect.asVoid,
		Effect.withSpan("internal.store.rebuild_summary", {
			attributes: { "maple.internal.end_day": endDay },
		}),
	)
}
