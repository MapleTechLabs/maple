/**
 * The hourly collector: catch every source up from its cursor in bounded steps, refresh plans and
 * the Postgres snapshot, rebuild the page tables, prune, and record the run. It never fails, and a
 * collect phase cut off by its timeout still rebuilds the summary and finishes the run.
 */
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	Array as Arr,
	Cause,
	Clock,
	Duration,
	Effect,
	Number as Num,
	Option,
	type Redacted,
	Ref,
	Schema,
	String as Str,
} from "effect"
import type { HttpClient } from "effect/http"
import { CursorRow, cursorView, SELECT_CURSORS } from "../store/cursors.ts"
import { d1Batch, d1Query, decodeRows, encodeJsonParam, jsonRowsStatements, statement } from "../store/d1.ts"
import { dayOf, floorDay, floorHour, DAY_SECONDS, HOUR_SECONDS } from "../store/days.ts"
import { rebuildSummary } from "../store/summary.ts"
import { decodePlanRows, orgPlansOf, plansSql } from "./plans.ts"
import { PgReader } from "./postgres.ts"
import { fetchCreated, fetchEver, inspectTables, type PgTable } from "./postgres-source.ts"
import { POSTGRES_SOURCES, TINYBIRD_SOURCES, type TinybirdSource } from "./sources.ts"
import { type Budget, beforeDeadline, runSteps, type SourceOutcome, takeQuery } from "./steps.ts"
import { tinybirdQuery, type TinybirdQueryOptions, type TinybirdTarget } from "./tinybird.ts"

export { PgQueryError, PgReader, type PgReaderApi, pgReaderLayer } from "./postgres.ts"

export interface CollectorConfig {
	readonly tinybirdHost: string
	readonly tinybirdToken: Redacted.Redacted
	readonly internalOrgId: string
}

/** Knobs for tests and the admin trigger; the hourly cron uses the defaults. */
export interface CollectorTuning {
	readonly maxQueries?: number
	readonly maxFireMs?: number
	/** The whole collect phase (inspect, cursors, steps, plans) is cut off here; the summary still runs. */
	readonly phaseTimeoutMs?: number
	readonly retryBase?: TinybirdQueryOptions["retryBase"]
}

/** Tinybird queries per fire: a 180-day backfill (~720 queries) takes about nine hourly fires. */
export const MAX_TINYBIRD_QUERIES = 80
/** Stop starting new steps after four minutes. */
export const MAX_FIRE_MS = 240_000
/** Room past the deadline for steps already in flight, up to three 30 s Tinybird attempts. */
export const PHASE_GRACE_MS = 100_000
/**
 * `POST /admin/collect` runs inside `waitUntil`, which lasts about 30 s after the response: a short
 * fire that always reaches the summary rebuild. The cron does the real backfill.
 */
export const ADMIN_TUNING: CollectorTuning = { maxQueries: 8, maxFireMs: 12_000, phaseTimeoutMs: 20_000 }
/** A `running` run older than the longest fire cannot still be going. */
export const STALE_RUN_MS = Num.sum(Num.sum(MAX_FIRE_MS, PHASE_GRACE_MS), 60_000)
/** Hours close ten minutes late, so spans that arrive a little late are still counted. */
export const LAG_SECONDS = 600
/** Days close three hours late: hourly rollups and `LastSeen` updates for 23:00 land after midnight. */
export const DAY_LAG_SECONDS = Num.multiply(3, HOUR_SECONDS)
const CONCURRENCY = 4
/** One Postgres query can cover the whole backfill. */
const PG_STEP_SECONDS = Num.multiply(200, DAY_SECONDS)
const PG_BACKFILL_DAYS = 180
const ERROR_LIMIT = 2000

const RunId = Schema.Struct({ id: Schema.Number })

const startRun = (db: D1Database, startedAt: number) =>
	d1Batch(db, "collector_start", [
		// An overlapping fire still inside its budget keeps its row; only abandoned runs are closed.
		statement(
			"UPDATE collector_runs SET status = 'error', error = 'did not finish' WHERE status = 'running' AND started_at < ?1",
			Num.subtract(startedAt, STALE_RUN_MS),
		),
		statement(
			"INSERT INTO collector_runs (started_at, status) VALUES (?1, 'running') RETURNING id",
			startedAt,
		),
	]).pipe(
		Effect.flatMap((results) => decodeRows("collector_start", RunId, Arr.flatten(results))),
		Effect.map((rows) => Option.map(Arr.head(rows), (row) => row.id)),
	)

const finishRun = (
	db: D1Database,
	runId: Option.Option<number>,
	run: { readonly startedAt: number; readonly hours: number; readonly errors: ReadonlyArray<string> },
) =>
	Effect.gen(function* () {
		const finishedAt = yield* Clock.currentTimeMillis
		const status = Arr.isReadonlyArrayNonEmpty(run.errors) ? "error" : "ok"
		const error = Arr.isReadonlyArrayNonEmpty(run.errors)
			? Str.slice(0, ERROR_LIMIT)(Arr.join(run.errors, "; "))
			: null
		const hours = Num.round(run.hours, 0)
		const write = Option.match(runId, {
			onSome: (id) =>
				statement(
					"UPDATE collector_runs SET finished_at = ?2, status = ?3, hours_collected = ?4, error = ?5 WHERE id = ?1",
					id,
					finishedAt,
					status,
					hours,
					error,
				),
			onNone: () =>
				statement(
					"INSERT INTO collector_runs (started_at, finished_at, status, hours_collected, error) VALUES (?1, ?2, ?3, ?4, ?5)",
					run.startedAt,
					finishedAt,
					status,
					hours,
					error,
				),
		})
		yield* d1Batch(db, "collector_finish", [
			write,
			statement("DELETE FROM collector_runs WHERE id <= (SELECT MAX(id) - 500 FROM collector_runs)"),
		])
	})

/** One cursor's seed: where a new source starts, and the features it feeds. */
interface CursorSeed {
	readonly source: string
	readonly hour: number
	readonly features: ReadonlyArray<string>
}

const SEED_CURSORS_SQL = `INSERT INTO collector_cursor (source, hour, features)
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
FROM json_each(?1) WHERE true
ON CONFLICT (source) DO UPDATE SET features = excluded.features`

/**
 * Drop cursors of sources the catalog no longer has (renamed or removed),
 * create missing ones at the backfill start, then read them all. Three statements, one batch.
 */
const loadCursors = (db: D1Database, seeds: ReadonlyArray<CursorSeed>, known: ReadonlyArray<string>) =>
	d1Batch(db, "collector_cursors", [
		statement(
			"DELETE FROM collector_cursor WHERE source NOT IN (SELECT value FROM json_each(?1))",
			encodeJsonParam(known),
		),
		...jsonRowsStatements(SEED_CURSORS_SQL, seeds, (seed) => [
			seed.source,
			seed.hour,
			Arr.join(seed.features, ","),
		]),
		statement(SELECT_CURSORS),
	]).pipe(
		Effect.flatMap((results) =>
			decodeRows(
				"collector_cursors",
				CursorRow,
				Option.getOrElse(Arr.last(results), () => []),
			),
		),
		Effect.map((rows) => new Map(Arr.map(rows, (row) => [row.source, row.hour] as const))),
	)

/**
 * Every source in the code's catalog. Only these decide pruning: a table that failed inspection
 * keeps its cursor, because re-seeding it would add its whole backfill to `usage_daily` again.
 */
const KNOWN_SOURCES: ReadonlyArray<string> = [
	...Arr.map(TINYBIRD_SOURCES, (s) => s.name),
	...Arr.map(POSTGRES_SOURCES, (s) => s.name),
]

const backfillStart = (nowSeconds: number, days: number): number =>
	Num.subtract(floorDay(nowSeconds), Num.multiply(days, DAY_SECONDS))

const targetOf = (source: TinybirdSource, nowSeconds: number): number => {
	return source.grain === "day"
		? floorDay(Num.subtract(nowSeconds, DAY_LAG_SECONDS))
		: floorHour(Num.subtract(nowSeconds, LAG_SECONDS))
}

const collectTinybird = (
	db: D1Database,
	target: TinybirdTarget,
	config: CollectorConfig,
	budget: Budget,
	cursors: ReadonlyMap<string, number>,
	nowSeconds: number,
	retryBase: TinybirdQueryOptions["retryBase"],
) =>
	Effect.forEach(
		TINYBIRD_SOURCES,
		(source) =>
			runSteps(db, {
				source: source.name,
				from: cursors.get(source.name) ?? backfillStart(nowSeconds, source.backfillDays),
				target: targetOf(source, nowSeconds),
				stepSeconds: source.stepSeconds,
				mayStep: takeQuery(budget),
				fetch: (range) =>
					tinybirdQuery(target, source.sql(range, config.internalOrgId), {
						retryBase,
						attributes: {
							"maple.internal.source": source.name,
							"maple.internal.feature": Arr.join(source.features, ","),
							"maple.internal.range.start": range.start,
							"maple.internal.range.end": range.end,
						},
					}).pipe(Effect.flatMap(source.toRows)),
			}),
		{ concurrency: CONCURRENCY },
	)

const PLAN_INSERT_SQL = `INSERT INTO org_plan (org_id, plan, paying, updated_at)
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
	json_extract(value, '$[3]')
FROM json_each(?1)`

/**
 * Replace org_plan in one batch of two statements. An empty answer (an attribute renamed, say) is a
 * warning and keeps the previous plans, so the paying split is never zeroed by accident.
 */
const refreshPlans = (
	db: D1Database,
	target: TinybirdTarget,
	config: CollectorConfig,
	note: (message: string) => Effect.Effect<void>,
) =>
	Effect.gen(function* () {
		const raw = yield* tinybirdQuery(target, plansSql(config.internalOrgId), {
			attributes: { "maple.internal.source": "tb:plans" },
		})
		const rows = yield* decodePlanRows(raw)
		const plans = orgPlansOf(rows)
		if (!Arr.isReadonlyArrayNonEmpty(plans)) {
			yield* note("plans: the plan query returned no rows; kept the previous plans")
			return 0
		}
		yield* d1Batch(db, "collector_plans", [
			statement("DELETE FROM org_plan"),
			...jsonRowsStatements(PLAN_INSERT_SQL, plans, (p) => [
				p.org,
				p.plan,
				p.paying ? 1 : 0,
				p.updatedAt,
			]),
		])
		return plans.length
	})

const EVER_UPSERT_SQL = `INSERT OR REPLACE INTO feature_ever (feature, orgs_ever, orgs_first_30d, computed_at)
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), ?2
FROM json_each(?1)`

const collectPostgres = (
	db: D1Database,
	tables: ReadonlyArray<PgTable>,
	config: CollectorConfig,
	budget: Budget,
	cursors: ReadonlyMap<string, number>,
	nowSeconds: number,
) =>
	Effect.gen(function* () {
		const target = floorHour(Num.subtract(nowSeconds, LAG_SECONDS))
		const outcomes = yield* Effect.forEach(
			tables,
			(table) =>
				runSteps(db, {
					source: table.source.name,
					from: cursors.get(table.source.name) ?? backfillStart(nowSeconds, PG_BACKFILL_DAYS),
					target,
					stepSeconds: PG_STEP_SECONDS,
					mayStep: beforeDeadline(budget),
					fetch: (range) => fetchCreated(table, range, config.internalOrgId),
				}),
			{ concurrency: 2 },
		)
		const ever = yield* Effect.forEach(
			tables,
			(table) => Effect.result(fetchEver(table, nowSeconds, config.internalOrgId)),
			{ concurrency: 2 },
		)
		const computedAt = Num.multiply(nowSeconds, 1000)
		const everErrors = Arr.getSomes(
			Arr.map(ever, (r) =>
				r._tag === "Failure" ? Option.some(`ever: ${r.failure.message}`) : Option.none(),
			),
		)
		const everRows = Arr.getSomes(
			Arr.map(ever, (r) => (r._tag === "Success" ? Option.some(r.success) : Option.none())),
		)
		if (Arr.isReadonlyArrayNonEmpty(everRows)) {
			yield* d1Batch(db, "collector_ever", [
				statement(
					EVER_UPSERT_SQL,
					encodeJsonParam(Arr.map(everRows, (row) => [row.feature, row.orgs, row.first30d])),
					computedAt,
				),
			])
		}
		return { outcomes, everErrors }
	})

const describe = (outcome: SourceOutcome): Option.Option<string> =>
	Option.map(outcome.error, (message) => `${outcome.source}: ${message}`)

/** The current sources' cursors, read after the steps, and the day the page's windows end on. */
const summaryEnd = (db: D1Database, known: ReadonlyArray<string>) =>
	d1Query(db, "collector_through", CursorRow, statement(SELECT_CURSORS)).pipe(
		Effect.map((rows) => cursorView(Arr.filter(rows, (row) => Arr.contains(known, row.source)))),
	)

interface Collected {
	readonly outcomes: ReadonlyArray<SourceOutcome>
	readonly plans: Option.Option<number>
}

/** One cron fire. */
/** What a fire reports back: the errors its run recorded, empty when every stage worked. */
export interface FireOutcome {
	readonly errors: ReadonlyArray<string>
}

export const runCollector = (
	db: D1Database,
	config: CollectorConfig,
	tuning?: CollectorTuning,
): Effect.Effect<FireOutcome, never, HttpClient.HttpClient | PgReader> =>
	Effect.gen(function* () {
		const startedAt = yield* Clock.currentTimeMillis
		const nowSeconds = Math.floor(Num.divideUnsafe(startedAt, 1000))
		const errors = yield* Ref.make<ReadonlyArray<string>>([])
		const note = (message: string) => Ref.update(errors, (all) => Arr.append(all, message))
		const stage = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
			effect.pipe(
				Effect.asSome,
				// Interrupts (the phase timeout) pass through; failures become notes on the run.
				Effect.catchCauseIf(
					(cause) => !Cause.hasInterruptsOnly(cause),
					(cause) => Effect.as(note(`${name}: ${summarizeCause(cause)}`), Option.none<A>()),
				),
			)

		const started = yield* stage("start", startRun(db, startedAt))
		const runId = Option.flatten(started)
		const target: TinybirdTarget = { host: config.tinybirdHost, token: config.tinybirdToken }
		const maxFireMs = tuning?.maxFireMs ?? MAX_FIRE_MS
		const budget: Budget = {
			queries: yield* Ref.make(tuning?.maxQueries ?? MAX_TINYBIRD_QUERIES),
			deadline: Num.sum(startedAt, maxFireMs),
		}
		const phaseTimeoutMs = tuning?.phaseTimeoutMs ?? Num.sum(maxFireMs, PHASE_GRACE_MS)

		const collect = Effect.gen(function* () {
			const inspected = yield* stage("postgres_inspect", inspectTables(POSTGRES_SOURCES))
			const tables = Option.getOrElse(inspected, (): ReadonlyArray<PgTable> => [])
			const seeds: ReadonlyArray<CursorSeed> = [
				...Arr.map(TINYBIRD_SOURCES, (s) => ({
					source: s.name,
					hour: backfillStart(nowSeconds, s.backfillDays),
					features: s.features,
				})),
				...Arr.map(tables, (t) => ({
					source: t.source.name,
					hour: backfillStart(nowSeconds, PG_BACKFILL_DAYS),
					features: [t.source.feature],
				})),
			]
			const loaded = yield* stage("cursors", loadCursors(db, seeds, KNOWN_SOURCES))
			const cursors = Option.getOrElse(loaded, () => new Map<string, number>())

			const [tinybird, plans, postgres] = yield* Effect.all(
				[
					collectTinybird(db, target, config, budget, cursors, nowSeconds, tuning?.retryBase),
					stage("plans", refreshPlans(db, target, config, note)),
					stage(
						"postgres_collect",
						collectPostgres(db, tables, config, budget, cursors, nowSeconds),
					),
				],
				{ concurrency: 3 },
			)
			const pgOutcomes = Option.match(postgres, { onNone: () => [], onSome: (p) => p.outcomes })
			yield* Effect.forEach(
				Option.match(postgres, { onNone: () => [], onSome: (p) => p.everErrors }),
				note,
				{ discard: true },
			)
			return { outcomes: [...tinybird, ...pgOutcomes], plans } satisfies Collected
		})

		// Steps already applied stay applied; a cut-off fire still rebuilds the summary and finishes.
		const collected = yield* collect.pipe(
			Effect.timeoutOrElse({
				duration: Duration.millis(phaseTimeoutMs),
				orElse: () =>
					Effect.as(note(`collect: stopped after ${phaseTimeoutMs} ms; finished steps are kept`), {
						outcomes: [],
						plans: Option.none(),
					} satisfies Collected),
			}),
		)
		const { outcomes } = collected
		yield* Effect.forEach(Arr.getSomes(Arr.map(outcomes, describe)), note, { discard: true })

		const view = yield* stage(
			"summary",
			summaryEnd(db, KNOWN_SOURCES).pipe(
				Effect.tap((v) =>
					Option.match(v.through, {
						onNone: () => Effect.void,
						onSome: (hour) => rebuildSummary(db, dayOf(hour)),
					}),
				),
			),
		)
		const through = Option.flatMap(view, (v) => v.through)
		const lagging = Option.match(view, { onNone: () => [], onSome: (v) => v.lagging })

		const hours = Arr.reduce(outcomes, 0, (acc, o) => Num.sum(acc, o.hours))
		const all = yield* Ref.get(errors)
		yield* stage("finish", finishRun(db, runId, { startedAt, hours, errors: all }))
		yield* Effect.logInfo("Feature usage collector fire finished").pipe(
			Effect.annotateLogs({
				steps: Arr.reduce(outcomes, 0, (acc, o) => Num.sum(acc, o.steps)),
				rows: Arr.reduce(outcomes, 0, (acc, o) => Num.sum(acc, o.rows)),
				hours: Num.round(hours, 0),
				plans: Option.getOrElse(collected.plans, () => 0),
				collectedThrough: Option.getOrNull(through),
				laggingSources: Arr.join(
					Arr.map(lagging, (row) => row.source),
					",",
				),
				errors: all.length,
				"error.message": Option.getOrNull(Arr.head(all)),
			}),
		)
		return { errors: all } satisfies FireOutcome
	}).pipe(
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.succeed({ errors: [] } satisfies FireOutcome)
				: Effect.logError("Feature usage collector fire failed").pipe(
						Effect.annotateLogs({ "error.message": summarizeCause(cause) }),
						Effect.as({ errors: [summarizeCause(cause)] } satisfies FireOutcome),
					),
		),
		Effect.withSpan("internal.collector.run"),
	)
