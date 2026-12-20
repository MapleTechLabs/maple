import {
	Array as Arr,
	Clock,
	Effect,
	Fiber,
	Layer,
	Number as Num,
	Option,
	Order,
	Record as Rec,
	Redacted,
	Ref,
	String as Str,
} from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { INTERNAL_STATS_TABLE_NAMES } from "@maple/db/roles"
import { FEATURES } from "../model.ts"
import { readInventory } from "../store/index.ts"
import { SqliteD1 } from "../store/testing/sqlite-d1-test-support.ts"
import { BINDINGS, type Binding } from "./catalog.ts"
import { DAY_LAG_SECONDS, PgReader, runCollector, STALE_RUN_MS } from "./index.ts"
import { orgPlansOf } from "./plans.ts"
import { apiFeatureOf, POSTGRES_SOURCES, TINYBIRD_SOURCES } from "./sources.ts"
import { runSteps, writeStep } from "./steps.ts"
import { TinybirdError, tinybirdQuery } from "./tinybird.ts"

const INTERNAL = "org_internal"
const config = {
	tinybirdHost: "https://tb.test/",
	tinybirdToken: Redacted.make("tok"),
	internalOrgId: INTERNAL,
}
const target = { host: config.tinybirdHost, token: config.tinybirdToken }

const sqlOf = (request: HttpClientRequest.HttpClientRequest): string =>
	request.body._tag === "Uint8Array"
		? (new URLSearchParams(new TextDecoder().decode(request.body.body)).get("q") ?? "")
		: ""

/** A stub HttpClient that records every SQL query and answers with `reply`. */
const stubTinybird = (reply: (sql: string, call: number) => { status: number; body: unknown }) => {
	const calls: Array<string> = []
	const client = HttpClient.make((request) =>
		Effect.sync(() => {
			const sql = sqlOf(request)
			calls.push(sql)
			const { status, body } = reply(sql, calls.length)
			return HttpClientResponse.fromWeb(
				request,
				new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
			)
		}),
	)
	return { calls, layer: Layer.succeed(HttpClient.HttpClient, client) }
}

const stubPg = (
	reply: (sql: string, params: ReadonlyArray<unknown>) => ReadonlyArray<Record<string, unknown>>,
) => {
	const calls: Array<string> = []
	const layer = Layer.succeed(
		PgReader,
		PgReader.of({
			query: (sql, params) =>
				Effect.sync(() => {
					calls.push(sql)
					return reply(sql, params)
				}),
		}),
	)
	return { calls, layer }
}

const has = (part: string) => (sql: string) => Str.includes(part)(sql)
const nowDay = () => Math.floor(Effect.runSync(Clock.currentTimeMillis) / 1000 / 86_400)

const usage = (db: SqliteD1) =>
	db.all("SELECT feature, org_id, day, events FROM usage_daily ORDER BY feature, org_id, day")
const cursor = (db: SqliteD1, source: string) =>
	db.all("SELECT hour FROM collector_cursor WHERE source = ?", source)[0]?.hour
const setCursor = (db: SqliteD1, source: string, hour: number) =>
	db.run("INSERT INTO collector_cursor (source, hour) VALUES (?, ?)", source, hour)

describe("catalog", () => {
	it("binds every catalog feature, and nothing else", () => {
		const keys = Arr.map(FEATURES, (f) => f.key)
		expect(Rec.keys(BINDINGS).sort()).toEqual([...keys].sort())
	})

	it("counts exactly the Postgres tables the internal stats role may read", () => {
		const tables = Arr.flatMap(Rec.values(BINDINGS), (b) => (b.kind === "postgres" ? [b.table] : []))
		expect(Arr.dedupe(tables).sort()).toEqual([...INTERNAL_STATS_TABLE_NAMES].sort())
	})

	it("binds each feature to a source of the catalog's kind", () => {
		const kinds = {
			warehouse: ["service_usage", "feature_usage", "alert_checks"],
			page: ["page"],
			api: ["api"],
			ai: ["ai"],
			postgres: ["postgres"],
		}
		const bindings = new Map<string, Binding>(Rec.toEntries(BINDINGS))
		Arr.forEach(FEATURES, (f) => {
			expect(kinds[f.source]).toContain(bindings.get(f.key)?.kind)
		})
	})

	it("collects every non-Postgres feature from exactly one Tinybird source", () => {
		const collected = Arr.flatMap(TINYBIRD_SOURCES, (s) => s.features)
		const expected = Arr.map(
			Arr.filter(FEATURES, (f) => f.source !== "postgres"),
			(f) => f.key,
		)
		expect([...collected].sort()).toEqual([...expected, "_any_data"].sort())
		expect(POSTGRES_SOURCES).toHaveLength(Arr.filter(FEATURES, (f) => f.source === "postgres").length)
	})

	it("maps API write routes to their feature", () => {
		expect(apiFeatureOf("PATCH", "/v2/dashboards/:id")).toEqual(Option.some("api_dashboard_writes"))
		expect(apiFeatureOf("GET", "/v2/dashboards/:id")).toEqual(Option.none())
		expect(apiFeatureOf("POST", "/internal/integrations/github/start")).toEqual(
			Option.some("api_integration_connects"),
		)
		expect(apiFeatureOf("POST", "/v2/integrations/:provider/connect")).toEqual(
			Option.some("api_integration_connects"),
		)
		expect(apiFeatureOf("PUT", "/v2/device_credentials/:installation_id")).toEqual(
			Option.some("api_ios_app"),
		)
	})

	it("keeps the internal org out of every Tinybird query", () => {
		Arr.forEach(TINYBIRD_SOURCES, (source) => {
			expect(source.sql({ start: 0, end: 3600 }, INTERNAL)).toContain(`!= '${INTERNAL}'`)
		})
	})
})

describe("steps", () => {
	const row = (feature: string, org: string, day: number, events: number) => ({ feature, org, day, events })

	it("adds events on upsert and advances the cursor with the rows", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		await Effect.runPromise(
			writeStep(db, "s", { start: 0, end: 3600 }, [row("traces", "a", 0, 2), row("traces", "a", 0, 1)]),
		)
		await Effect.runPromise(
			writeStep(db, "s", { start: 3600, end: 7200 }, [
				row("traces", "a", 0, 4),
				row("logs", "b", 0, 1),
			]),
		)
		expect(usage(db)).toEqual([
			{ feature: "logs", org_id: "b", day: 0, events: 1 },
			{ feature: "traces", org_id: "a", day: 0, events: 7 },
		])
		expect(cursor(db, "s")).toBe(7200)
	})

	it("applies a step exactly once: a replayed step changes nothing", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		const step = writeStep(db, "s", { start: 0, end: 3600 }, [row("traces", "a", 0, 2)])
		await Effect.runPromise(step)
		const replay = await Effect.runPromise(Effect.flip(step))
		expect(replay.message).toContain("cursor for s moved")
		expect(usage(db)).toEqual([{ feature: "traces", org_id: "a", day: 0, events: 2 }])
		expect(cursor(db, "s")).toBe(3600)
	})

	it("writes a step's rows as one JSON parameter: a constant number of statements", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		const rows = Arr.map(Arr.range(1, 60), (i) => row("traces", `o${i}`, 0, 1))
		await Effect.runPromise(writeStep(db, "s", { start: 0, end: 3600 }, rows))
		// Guard, one upsert, cursor advance.
		expect(db.batches).toEqual([3])
		expect(usage(db)).toHaveLength(60)

		// 12,000 rows: three upserts of at most 5,000, still one batch.
		const many = Arr.map(Arr.range(1, 12_000), (i) => row("logs", `o${i}`, 1, 2))
		await Effect.runPromise(writeStep(db, "s", { start: 3600, end: 7200 }, many))
		expect(db.batches).toEqual([3, 5])
		expect(
			db.all("SELECT COUNT(*) AS n, SUM(events) AS e FROM usage_daily WHERE feature = 'logs'"),
		).toEqual([{ n: 12_000, e: 24_000 }])
	})

	it("adds to an existing day and keeps org ids with quotes and commas intact", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		const odd = `org_"x",'y'`
		await Effect.runPromise(writeStep(db, "s", { start: 0, end: 3600 }, [row("traces", odd, 0, 2)]))
		await Effect.runPromise(writeStep(db, "s", { start: 3600, end: 7200 }, [row("traces", odd, 0, 3)]))
		expect(usage(db)).toEqual([{ feature: "traces", org_id: odd, day: 0, events: 5 }])
	})

	it("steps from the cursor to the target in bounded ranges and stops at the budget", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		const ranges: Array<readonly [number, number]> = []
		const allowance = await Effect.runPromise(Ref.make(3))
		const outcome = await Effect.runPromise(
			runSteps(db, {
				source: "s",
				from: 0,
				target: 100,
				stepSeconds: 30,
				mayStep: Ref.modify(allowance, (n): readonly [boolean, number] => [n > 0, n - 1]),
				fetch: (range) =>
					Effect.sync(() => (ranges.push([range.start, range.end]), [row("traces", "a", 0, 1)])),
			}),
		)
		expect(ranges).toEqual([
			[0, 30],
			[30, 60],
			[60, 90],
		])
		expect(outcome).toMatchObject({ steps: 3, rows: 3, error: Option.none() })
		expect(cursor(db, "s")).toBe(90)

		// The next fire picks up at the cursor and ends exactly at the target.
		const next = await Effect.runPromise(
			runSteps(db, {
				source: "s",
				from: 90,
				target: 100,
				stepSeconds: 30,
				mayStep: Effect.succeed(true),
				fetch: (range) => Effect.sync(() => (ranges.push([range.start, range.end]), [])),
			}),
		)
		expect(ranges.at(-1)).toEqual([90, 100])
		expect(next.steps).toBe(1)
		expect(cursor(db, "s")).toBe(100)
	})

	it("stops a source at its first error and leaves the cursor where it was", async () => {
		const db = new SqliteD1()
		setCursor(db, "s", 0)
		const outcome = await Effect.runPromise(
			runSteps(db, {
				source: "s",
				from: 0,
				target: 100,
				stepSeconds: 30,
				mayStep: Effect.succeed(true),
				fetch: (range) =>
					range.start === 30
						? Effect.fail({ message: "boom" })
						: Effect.succeed([row("traces", "a", 0, 1)]),
			}),
		)
		expect(outcome).toMatchObject({ steps: 1, error: Option.some("boom") })
		expect(cursor(db, "s")).toBe(30)
	})
})

describe("tinybirdQuery", () => {
	it("retries 5xx and 408, then returns the rows", async () => {
		const tb = stubTinybird((_, call) =>
			call === 1
				? { status: 503, body: "busy" }
				: call === 2
					? { status: 408, body: "timeout" }
					: { status: 200, body: { data: [{ x: 1 }] } },
		)
		const rows = await Effect.runPromise(
			tinybirdQuery(target, "SELECT 1", { retryBase: "1 millis" }).pipe(Effect.provide(tb.layer)),
		)
		expect(rows).toEqual([{ x: 1 }])
		expect(tb.calls).toEqual(["SELECT 1 FORMAT JSON", "SELECT 1 FORMAT JSON", "SELECT 1 FORMAT JSON"])
	})

	it("gives up after the retries", async () => {
		const tb = stubTinybird(() => ({ status: 500, body: "down" }))
		const error = await Effect.runPromise(
			Effect.flip(
				tinybirdQuery(target, "SELECT 1", { retryBase: "1 millis" }).pipe(Effect.provide(tb.layer)),
			),
		)
		expect(error).toBeInstanceOf(TinybirdError)
		expect(error.status).toBe(500)
		expect(tb.calls).toHaveLength(3)
	})

	it("does not retry a 400", async () => {
		const tb = stubTinybird(() => ({ status: 400, body: "bad sql" }))
		const error = await Effect.runPromise(
			Effect.flip(
				tinybirdQuery(target, "SELECT 1", { retryBase: "1 millis" }).pipe(Effect.provide(tb.layer)),
			),
		)
		expect(error.retryable).toBe(false)
		expect(error.message).toContain("bad sql")
		expect(tb.calls).toHaveLength(1)
	})
})

describe("orgPlansOf", () => {
	it("takes the latest active plan, ignores add-ons, and treats cancelled and trial plans as not paying", () => {
		const plans = orgPlansOf([
			// Upgraded from the no-card trial to startup.
			{ org: "a", plan: "trial", started: 10, cancelled: 20 },
			{ org: "a", plan: "startup", started: 20, cancelled: 0 },
			{ org: "a", plan: "enterprise_sso", started: 30, cancelled: 0 },
			// Still on the trial.
			{ org: "b", plan: "trial", started: 10, cancelled: 0 },
			// Cancelled (the cancel fired twice, same max).
			{ org: "c", plan: "startup", started: 10, cancelled: 40 },
		])
		expect(
			Arr.sort(
				plans,
				Order.mapInput(Order.String, (p: { readonly org: string }) => p.org),
			),
		).toEqual([
			{ org: "a", plan: "startup", paying: true, updatedAt: 20 },
			{ org: "b", plan: "trial", paying: false, updatedAt: 10 },
			{ org: "c", plan: "startup (cancelled)", paying: false, updatedAt: 40 },
		])
	})
})

describe("runCollector", () => {
	const DAY = 86_400

	const pgColumns = (tables: ReadonlyArray<readonly [string, string]>) =>
		Arr.flatMap(tables, ([table, type]) => [
			{ table_name: table, column_name: "org_id", data_type: "text" },
			{ table_name: table, column_name: "created_at", data_type: type },
		])

	it("caps Tinybird queries per fire, skips missing Postgres tables and records the run", async () => {
		const db = new SqliteD1()
		// Inside the backfill and retention, so the rows survive the prune.
		const day = nowDay() - 170
		let served = 0
		const tb = stubTinybird((sql) => {
			if (has("plan_started")(sql))
				return {
					status: 200,
					body: {
						data: Arr.map(Arr.range(1, 300), (i) => ({
							org: `o${i}`,
							plan: "startup",
							started: "5",
							cancelled: "0",
						})),
					},
				}
			if (has("FROM service_usage")(sql) && served++ === 0)
				return {
					status: 200,
					body: {
						data: [
							{ feature: "traces", org: "o1", day, events: "3" },
							{ feature: "_any_data", org: "o1", day, events: 4 },
						],
					},
				}
			return { status: 200, body: { data: [] } }
		})
		const pg = stubPg((sql) => {
			if (has("information_schema")(sql))
				return pgColumns([
					["dashboards", "timestamp with time zone"],
					["api_keys", "bigint"],
				])
			if (has("min(created_at)")(sql)) return [{ orgs: 3, first30d: 1 }]
			return [{ org: "o1", day, events: 2 }]
		})

		await Effect.runPromise(
			runCollector(db, config, { maxQueries: 5 }).pipe(Effect.provide([tb.layer, pg.layer])),
		)

		const sourceQueries = Arr.filter(tb.calls, (sql) => !has("plan_started")(sql))
		expect(sourceQueries).toHaveLength(5)
		expect(Arr.some(tb.calls, (sql) => has("plan_started")(sql))).toBe(true)

		// Only the tables that exist got a cursor, were queried, and have an ever row.
		expect(cursor(db, "pg:pg_dashboards")).toBeGreaterThan(0)
		expect(cursor(db, "pg:pg_api_keys")).toBeGreaterThan(0)
		expect(cursor(db, "pg:pg_alert_rules")).toBeUndefined()
		expect(Arr.some(pg.calls, (sql) => has('"alert_rules"')(sql))).toBe(false)
		expect(Arr.some(pg.calls, (sql) => has("$1::bigint * 1000")(sql))).toBe(true)
		expect(
			db.all("SELECT feature, orgs_ever, orgs_first_30d FROM feature_ever ORDER BY feature"),
		).toEqual([
			{ feature: "pg_api_keys", orgs_ever: 3, orgs_first_30d: 1 },
			{ feature: "pg_dashboards", orgs_ever: 3, orgs_first_30d: 1 },
		])

		// The first service_usage step carried rows; Postgres caught up in one step.
		expect(usage(db)).toEqual(
			expect.arrayContaining([
				{ feature: "_any_data", org_id: "o1", day, events: 4 },
				{ feature: "traces", org_id: "o1", day, events: 3 },
				{ feature: "pg_dashboards", org_id: "o1", day, events: 2 },
			]),
		)
		expect(db.all("SELECT COUNT(*) AS n FROM org_plan WHERE paying = 1")).toEqual([{ n: 300 }])
		expect(db.all("SELECT org_id, plan, paying FROM org_plan WHERE org_id = 'o1'")).toEqual([
			{ org_id: "o1", plan: "startup", paying: 1 },
		])
		// 300 plans, 60-odd cursors and every step stay a handful of statements per batch.
		expect(Num.ReducerMax.combineAll(db.batches)).toBeLessThanOrEqual(5)

		const runs = db.all("SELECT status, error, hours_collected, finished_at FROM collector_runs")
		expect(runs).toHaveLength(1)
		expect(runs[0]).toMatchObject({ status: "ok", error: null })
		expect(runs[0]!.finished_at).not.toBeNull()
		expect(Number(runs[0]!.hours_collected)).toBeGreaterThan(0)
	})

	it("catches up from existing cursors and rebuilds the summary at the slowest one", async () => {
		const db = new SqliteD1()
		const today = nowDay()
		Arr.forEach(TINYBIRD_SOURCES, (source) => setCursor(db, source.name, (today - 1) * DAY))
		db.run("INSERT INTO usage_daily VALUES ('traces', 'o1', ?, 5)", today - 2)
		const tb = stubTinybird(() => ({ status: 200, body: { data: [] } }))
		const pg = stubPg(() => [])
		await Effect.runPromise(runCollector(db, config).pipe(Effect.provide([tb.layer, pg.layer])))

		// One step per cheap source; the two traces sources take 12-hour steps over the day or so.
		const steps = Arr.filter(tb.calls, (sql) => !has("plan_started")(sql)).length
		expect(steps).toBeGreaterThanOrEqual(TINYBIRD_SOURCES.length + 2)
		expect(steps).toBeLessThanOrEqual(TINYBIRD_SOURCES.length + 4)
		const minHour = Number(db.all("SELECT MIN(hour) AS h FROM collector_cursor")[0]!.h)
		// Day-grain sources close a day DAY_LAG_SECONDS late, so shortly after midnight they hold yesterday.
		const nowSeconds = Effect.runSync(Clock.currentTimeMillis) / 1000
		const dayClosed = Math.floor((nowSeconds - DAY_LAG_SECONDS) / DAY) * DAY
		expect(minHour).toBeGreaterThanOrEqual(Num.min(today * DAY - 2 * 3600, dayClosed))
		const endDay = Math.floor(minHour / DAY)
		expect(
			db.all("SELECT orgs, events, end_day FROM summary WHERE feature = 'traces' AND window_days = 7"),
		).toEqual([{ orgs: 1, events: 5, end_day: endDay }])
	})

	it("records errors and keeps going when Tinybird and Postgres fail", async () => {
		const db = new SqliteD1()
		const tb = stubTinybird(() => ({ status: 401, body: "bad token" }))
		const failing = Layer.succeed(
			PgReader,
			PgReader.of({ query: () => Effect.die(new Error("no route to database")) }),
		)
		await Effect.runPromise(
			runCollector(db, config, { maxQueries: 3 }).pipe(Effect.provide([tb.layer, failing])),
		)
		const run = db.all("SELECT status, error FROM collector_runs")[0]!
		expect(run.status).toBe("error")
		expect(String(run.error)).toContain("bad token")
		expect(String(run.error)).toContain("no route to database")
		expect(usage(db)).toEqual([])
	})
})

/** Let real promises (the test D1) settle while the TestClock holds still. */
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))

describe("timeouts", () => {
	it("times out a Tinybird attempt that never answers, retries, then fails retryable", async () => {
		let calls = 0
		const hanging = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make(() => Effect.suspend(() => ((calls += 1), Effect.never))),
		)
		const error = await Effect.runPromise(
			Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(
					Effect.flip(tinybirdQuery(target, "SELECT 1", { retryBase: "1 millis" })),
				)
				yield* Effect.forEach(Arr.range(1, 4), () => TestClock.adjust("31 seconds"), {
					discard: true,
				})
				return yield* Fiber.join(fiber)
			}).pipe(Effect.provide([hanging, TestClock.layer()])),
		)
		expect(error).toBeInstanceOf(TinybirdError)
		expect(error.retryable).toBe(true)
		expect(error.message).toContain("timeout")
		expect(calls).toBe(3)
	})

	it("cuts off a collect phase stuck on Postgres and still rebuilds the summary and finishes", async () => {
		const db = new SqliteD1()
		const nowMs = Effect.runSync(Clock.currentTimeMillis)
		const today = Math.floor(nowMs / 1000 / 86_400)
		Arr.forEach(TINYBIRD_SOURCES, (source) => setCursor(db, source.name, (today - 1) * 86_400))
		db.run("INSERT INTO usage_daily VALUES ('traces', 'o1', ?, 5)", today - 2)
		const tb = stubTinybird(() => ({ status: 200, body: { data: [] } }))
		const stuck = Layer.succeed(PgReader, PgReader.of({ query: () => Effect.never }))
		await Effect.runPromise(
			Effect.gen(function* () {
				yield* TestClock.setTime(nowMs)
				const fiber = yield* Effect.forkChild(runCollector(db, config, { phaseTimeoutMs: 5_000 }))
				yield* settle
				yield* TestClock.adjust("6 seconds")
				yield* settle
				yield* Fiber.join(fiber)
			}).pipe(Effect.provide([tb.layer, stuck, TestClock.layer()])),
		)
		const run = db.all("SELECT status, error, finished_at FROM collector_runs")[0]!
		expect(run.status).toBe("error")
		expect(String(run.error)).toContain("collect: stopped after 5000 ms")
		expect(run.finished_at).not.toBeNull()
		expect(db.all("SELECT orgs FROM summary WHERE feature = 'traces' AND window_days = 7")).toEqual([
			{ orgs: 1 },
		])
	})
})

describe("runCollector cursors", () => {
	const DAY = 86_400
	const empty = () => ({ status: 200, body: { data: [] } })
	const noTables = stubPg(() => [])
	const lastSource = Option.getOrThrow(Arr.last(TINYBIRD_SOURCES))
	const featureOf = (source: typeof lastSource) =>
		Option.getOrThrow(Arr.findFirst(source.features, (f) => f !== "_any_data"))

	const fire = (db: SqliteD1, tb: Layer.Layer<HttpClient.HttpClient>, pg = noTables.layer) =>
		Effect.runPromise(runCollector(db, config).pipe(Effect.provide([tb, pg])))

	/** The summary's end day; a usage row makes sure the rebuild writes one. */
	const endDay = (db: SqliteD1) =>
		Number(db.all("SELECT MAX(end_day) AS d FROM summary")[0]?.d ?? Number.NaN)
	const someUsage = (db: SqliteD1, today: number) =>
		db.run("INSERT INTO usage_daily VALUES ('traces', 'o1', ?, 5)", today - 2)

	it("a source failing every fire does not freeze the other features", async () => {
		const db = new SqliteD1()
		const today = nowDay()
		const stuckAt = (today - 10) * DAY
		Arr.forEach(TINYBIRD_SOURCES, (s) =>
			setCursor(db, s.name, s.name === lastSource.name ? stuckAt : (today - 1) * DAY),
		)
		db.run("INSERT INTO usage_daily VALUES ('traces', 'o1', ?, 5)", today - 2)
		const stuckSql = `${lastSource.sql({ start: stuckAt, end: stuckAt + lastSource.stepSeconds }, INTERNAL)} FORMAT JSON`
		const tb = stubTinybird((sql) => (sql === stuckSql ? { status: 400, body: "bad column" } : empty()))

		await fire(db, tb.layer)
		await fire(db, tb.layer)

		expect(cursor(db, lastSource.name)).toBe(stuckAt)
		expect(endDay(db)).toBeGreaterThanOrEqual(today - 1)
		const view = await Effect.runPromise(readInventory(db))
		expect(view.collector.collectedThrough).toBeGreaterThanOrEqual((today - 1) * DAY * 1000)
		const byKey = (key: string) => Arr.findFirst(view.features, (f) => f.def.key === key)
		expect(Option.map(byKey(featureOf(lastSource)), (f) => f.dataThrough)).toEqual(
			Option.some(stuckAt * 1000),
		)
		expect(Option.map(byKey("traces"), (f) => f.dataThrough)).toEqual(Option.some(null))
		expect(String(db.all("SELECT error FROM collector_runs ORDER BY id DESC")[0]?.error)).toContain(
			"bad column",
		)
	})

	it("a new source starting its backfill does not roll the end day back", async () => {
		const db = new SqliteD1()
		const today = nowDay()
		someUsage(db, today)
		Arr.forEach(TINYBIRD_SOURCES, (s) => {
			if (s.name !== lastSource.name) setCursor(db, s.name, (today - 1) * DAY)
		})
		const tb = stubTinybird(empty)
		await Effect.runPromise(
			runCollector(db, config, { maxQueries: TINYBIRD_SOURCES.length + 4 }).pipe(
				Effect.provide([tb.layer, noTables.layer]),
			),
		)
		expect(Number(cursor(db, lastSource.name))).toBeLessThan((today - 30) * DAY)
		expect(endDay(db)).toBeGreaterThanOrEqual(today - 1)
		const view = await Effect.runPromise(readInventory(db))
		const lagging = Arr.findFirst(view.features, (f) => f.def.key === featureOf(lastSource))
		expect(Option.exists(lagging, (f) => f.dataThrough !== null)).toBe(true)
	})

	it("prunes cursors of sources the catalog dropped, never of tables that failed inspection", async () => {
		const db = new SqliteD1()
		const today = nowDay()
		Arr.forEach(TINYBIRD_SOURCES, (s) => setCursor(db, s.name, (today - 1) * DAY))
		someUsage(db, today)
		setCursor(db, "tb:renamed_source", 0)
		setCursor(db, "pg:pg_alert_rules", (today - 1) * DAY)
		setCursor(db, "pg:pg_dashboards", (today - 1) * DAY)
		const tb = stubTinybird(empty)

		// Inspection fails: no Postgres cursor is dropped, only the unknown Tinybird one.
		const failing = Layer.succeed(PgReader, PgReader.of({ query: () => Effect.die(new Error("down")) }))
		await fire(db, tb.layer, failing)
		expect(cursor(db, "tb:renamed_source")).toBeUndefined()
		expect(cursor(db, "pg:pg_alert_rules")).toBe((today - 1) * DAY)

		// Inspection works and finds only dashboards: alert_rules keeps its cursor, since re-seeding it
		// would add its whole backfill to usage_daily a second time.
		const onlyDashboards = stubPg((sql) =>
			has("information_schema")(sql)
				? [
						{ table_name: "dashboards", column_name: "org_id", data_type: "text" },
						{ table_name: "dashboards", column_name: "created_at", data_type: "bigint" },
					]
				: [],
		)
		await fire(db, tb.layer, onlyDashboards.layer)
		expect(cursor(db, "pg:pg_alert_rules")).toBe((today - 1) * DAY)
		expect(cursor(db, "pg:pg_dashboards")).toBeDefined()
		expect(endDay(db)).toBeGreaterThanOrEqual(today - 1)
	})

	it("keeps the previous plans when the plan query returns no rows", async () => {
		const db = new SqliteD1()
		db.run("INSERT INTO org_plan VALUES ('o1', 'startup', 1, 5)")
		await fire(db, stubTinybird(empty).layer)
		expect(db.all("SELECT org_id, paying FROM org_plan")).toEqual([{ org_id: "o1", paying: 1 }])
		expect(String(db.all("SELECT error FROM collector_runs")[0]?.error)).toContain(
			"kept the previous plans",
		)
	})

	it("leaves an overlapping fire's run alone and closes only abandoned ones", async () => {
		const db = new SqliteD1()
		const now = Effect.runSync(Clock.currentTimeMillis)
		db.run("INSERT INTO collector_runs (id, started_at, status) VALUES (1, ?, 'running')", now - 60_000)
		db.run(
			"INSERT INTO collector_runs (id, started_at, status) VALUES (2, ?, 'running')",
			now - STALE_RUN_MS - 60_000,
		)
		await fire(db, stubTinybird(empty).layer)
		expect(db.all("SELECT id, status, error FROM collector_runs WHERE id <= 2 ORDER BY id")).toEqual([
			{ id: 1, status: "running", error: null },
			{ id: 2, status: "error", error: "did not finish" },
		])
	})
})
