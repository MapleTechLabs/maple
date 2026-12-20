import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { FEATURES, WEEKS_SHOWN } from "../model.ts"
import { cursorView, laggingThrough } from "./cursors.ts"
import { dayToMs, fullWeekStarts, weekStartOf } from "./days.ts"
import { ANY_DATA, readFeatureOrgs, readInventory, rebuildSummary } from "./index.ts"
import { SqliteD1 } from "./testing/sqlite-d1-test-support.ts"

const END = 20_000 // exclusive end day for these tests

const use = (db: SqliteD1, feature: string, org: string, day: number, events = 1) =>
	db.run(
		"INSERT INTO usage_daily (feature, org_id, day, events) VALUES (?, ?, ?, ?)",
		feature,
		org,
		day,
		events,
	)

const plan = (db: SqliteD1, org: string, name: string, paying: boolean) =>
	db.run(
		"INSERT INTO org_plan (org_id, plan, paying, updated_at) VALUES (?, ?, ?, 0)",
		org,
		name,
		paying ? 1 : 0,
	)

const summaryRow = (db: SqliteD1, feature: string, window: number) =>
	db.all("SELECT * FROM summary WHERE feature = ? AND window_days = ?", feature, window)[0]

describe("days", () => {
	it("starts weeks on Monday", () => {
		// 1970-01-05 (day 4) was a Monday, 1970-01-11 (day 10) a Sunday.
		expect(weekStartOf(4)).toBe(4)
		expect(weekStartOf(10)).toBe(4)
		expect(weekStartOf(11)).toBe(11)
		expect(weekStartOf(3)).toBe(-3)
	})

	it("lists the last full weeks before the end day, oldest first", () => {
		const weeks = fullWeekStarts(11)
		expect(weeks).toHaveLength(WEEKS_SHOWN)
		expect(weeks.at(-1)).toBe(4)
		expect(weeks[0]).toBe(4 - 7 * (WEEKS_SHOWN - 1))
		// A Wednesday end day: the week it falls in is not full yet.
		expect(fullWeekStarts(13).at(-1)).toBe(4)
	})
})

describe("rebuildSummary", () => {
	it("counts orgs, previous orgs, repeat orgs, paying orgs and events at the window edges", async () => {
		const db = new SqliteD1()
		// a: every day of the 7-day window [END-7, END), paying.
		Arr.forEach(Arr.range(END - 7, END - 1), (day) => use(db, "traces", "a", day, 2))
		plan(db, "a", "startup", true)
		// d: once, on the last day in the window; on the no-card trial.
		use(db, "traces", "d", END - 1)
		plan(db, "d", "trial", false)
		// b: the day before the 7-day window; c: the first day of the previous window.
		use(db, "traces", "b", END - 8)
		use(db, "traces", "c", END - 14)
		// e: on the end day itself, which is not yet collected; f: before the previous window.
		use(db, "traces", "e", END)
		use(db, "traces", "f", END - 15)

		await Effect.runPromise(rebuildSummary(db, END))

		expect(summaryRow(db, "traces", 7)).toEqual({
			feature: "traces",
			window_days: 7,
			orgs: 2,
			prev_orgs: 2,
			repeat_orgs: 1,
			paying_orgs: 1,
			events: 15,
			end_day: END,
		})
		expect(summaryRow(db, "traces", 30)).toMatchObject({
			orgs: 5,
			prev_orgs: null,
			repeat_orgs: 1,
			paying_orgs: 1,
		})
	})

	it("keeps a feature seen only in the previous window, and prunes days past retention", async () => {
		const db = new SqliteD1()
		use(db, "logs", "a", END - 14)
		use(db, "logs", "old", END - 201)
		await Effect.runPromise(rebuildSummary(db, END))
		expect(summaryRow(db, "logs", 7)).toMatchObject({ orgs: 0, prev_orgs: 1 })
		expect(db.all("SELECT org_id FROM usage_daily")).toEqual([{ org_id: "a" }])
	})

	it("has no previous count when collected data starts inside the previous window", async () => {
		const db = new SqliteD1()
		// Rows reach back 14 days: enough to compare 7 days with the 7 before, not 30 with 30.
		use(db, "session_replay", "a", END - 14)
		use(db, "session_replay", "a", END - 1)

		await Effect.runPromise(rebuildSummary(db, END))

		expect(summaryRow(db, "session_replay", 7)).toMatchObject({ orgs: 1, prev_orgs: 1 })
		expect(summaryRow(db, "session_replay", 30)).toMatchObject({ orgs: 1, prev_orgs: null })
	})

	it("counts distinct orgs per full week", async () => {
		const db = new SqliteD1()
		const weeks = fullWeekStarts(END)
		const last = weeks.at(-1)!
		use(db, "traces", "a", last)
		use(db, "traces", "a", last + 6)
		use(db, "traces", "b", last + 3)
		use(db, "traces", "c", weeks[0]!)
		await Effect.runPromise(rebuildSummary(db, END))
		expect(
			db.all("SELECT week_start, orgs FROM weekly WHERE feature = 'traces' ORDER BY week_start"),
		).toEqual([
			{ week_start: weeks[0], orgs: 1 },
			{ week_start: last, orgs: 2 },
		])
	})
})

describe("readInventory", () => {
	const orgs = (n: number, prefix: string) => Arr.map(Arr.range(1, n), (i) => `${prefix}${i}`)

	it("builds features in catalog order with tiers against the active-org base", async () => {
		const db = new SqliteD1()
		const active = orgs(20, "o")
		Arr.forEach(active, (org) => use(db, ANY_DATA, org, END - 2))
		// traces: 10 of 20 (50%) is core.
		Arr.forEach(Arr.take(active, 10), (org) => use(db, "traces", org, END - 2))
		// logs: 4 of 20 (20%), one back on 3 days (25%) is build.
		Arr.forEach(Arr.take(active, 4), (org) => use(db, "logs", org, END - 2))
		use(db, "logs", "o1", END - 3)
		use(db, "logs", "o1", END - 4)
		// metrics: 4 of 20 and nobody comes back is watch; profiling: 3 orgs is cut.
		Arr.forEach(Arr.take(active, 4), (org) => use(db, "metrics", org, END - 2))
		Arr.forEach(Arr.take(active, 3), (org) => use(db, "profiling", org, END - 2))
		plan(db, "o1", "startup", true)
		db.run("INSERT INTO feature_ever VALUES ('pg_dashboards', 7, 2, 0)")
		// tb:c is five days behind the others: left out of "collected through", its features marked.
		db.run(
			"INSERT INTO collector_cursor VALUES ('tb:a', ?, 'traces'), ('tb:b', ?, ''), ('tb:c', ?, 'logs,metrics')",
			END * 86_400,
			END * 86_400 + 3600,
			(END - 5) * 86_400,
		)
		db.run(
			"INSERT INTO collector_runs (started_at, finished_at, status, hours_collected) VALUES (1, 2, 'ok', 5)",
		)
		await Effect.runPromise(rebuildSummary(db, END))

		const view = await Effect.runPromise(readInventory(db))
		expect(Arr.map(view.features, (f) => f.def.key)).toEqual(Arr.map(FEATURES, (f) => f.key))
		const byKey = (key: string) =>
			Option.getOrThrow(Arr.findFirst(view.features, (f) => f.def.key === key))
		expect(byKey("traces").tier).toBe("core")
		expect(byKey("logs").tier).toBe("build")
		expect(byKey("metrics").tier).toBe("watch")
		expect(byKey("profiling").tier).toBe("cut")
		expect(byKey("page_services").tier).toBe("cut")
		expect(byKey("logs").windows[30]).toEqual({
			orgs: 4,
			prevOrgs: null,
			repeatOrgs: 1,
			payingOrgs: 1,
			events: 6,
		})
		expect(byKey("traces").weekly).toHaveLength(WEEKS_SHOWN)
		expect(byKey("pg_dashboards").ever).toEqual({ orgs: 7, first30d: 2 })
		expect(byKey("pg_alert_rules").ever).toEqual({ orgs: 0, first30d: 0 })
		expect(byKey("traces").ever).toBeNull()
		expect(view.activeOrgs).toEqual({ 7: 20, 30: 20, 90: 20 })
		expect(view.payingOrgs).toBe(1)
		expect(byKey("logs").dataThrough).toBe((END - 5) * 86_400_000)
		expect(byKey("metrics").dataThrough).toBe((END - 5) * 86_400_000)
		expect(byKey("traces").dataThrough).toBeNull()
		expect(view.collector).toEqual({
			collectedThrough: END * 86_400_000,
			newestThrough: (END * 86_400 + 3600) * 1000,
			lastRun: { startedAt: 1, finishedAt: 2, status: "ok", error: null },
		})
	})

	it("reads an empty database before the first run", async () => {
		const view = await Effect.runPromise(readInventory(new SqliteD1()))
		expect(view.collector).toEqual({ collectedThrough: null, newestThrough: null, lastRun: null })
		expect(view.features).toHaveLength(FEATURES.length)
		expect(view.features[0]!.weekly).toEqual([])
	})
})

describe("cursorView", () => {
	const row = (source: string, hour: number, features = "") => ({ source, hour, features })

	it("leaves sources more than two days behind the newest out of the end, and lists them", () => {
		const day = 86_400
		const view = cursorView([
			row("a", 100 * day),
			row("b", 99 * day, "logs"),
			row("c", 97 * day, "logs,traces"),
			row("d", 10 * day, "traces"),
		])
		expect(view.through).toEqual(Option.some(99 * day))
		expect(view.newest).toEqual(Option.some(100 * day))
		expect(Arr.map(view.lagging, (r) => r.source)).toEqual(["c", "d"])
		expect(laggingThrough(view, "traces")).toEqual(Option.some(10 * day))
		expect(laggingThrough(view, "logs")).toEqual(Option.some(97 * day))
		expect(laggingThrough(view, "metrics")).toEqual(Option.none())
	})

	it("is empty without cursors", () => {
		expect(cursorView([])).toEqual({ through: Option.none(), newest: Option.none(), lagging: [] })
	})
})

describe("readFeatureOrgs", () => {
	it("lists the window's orgs by active days with plan and last seen", async () => {
		const db = new SqliteD1()
		use(db, "traces", "a", END - 1, 5)
		use(db, "traces", "b", END - 3, 1)
		use(db, "traces", "b", END - 2, 1)
		use(db, "traces", "c", END - 9, 1)
		plan(db, "b", "startup", true)
		await Effect.runPromise(rebuildSummary(db, END))

		const view = Option.getOrThrow(await Effect.runPromise(readFeatureOrgs(db, "traces", 7)))
		expect(view.window).toBe(7)
		expect(view.orgs).toEqual([
			{
				orgId: "b",
				activeDays: 2,
				events: 2,
				lastSeen: dayToMs(END - 2),
				plan: "startup",
				paying: true,
			},
			{ orgId: "a", activeDays: 1, events: 5, lastSeen: dayToMs(END - 1), plan: null, paying: false },
		])
		const thirty = Option.getOrThrow(await Effect.runPromise(readFeatureOrgs(db, "traces", 30)))
		expect(thirty.orgs).toHaveLength(3)
	})
})
