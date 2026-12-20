import { readFileSync } from "node:fs"
import { deserialize } from "node:v8"
import { PGlite } from "@electric-sql/pglite"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { Number as Num, Effect, Layer, Option, Schema, Tracer, Array as Arr, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { afterAll, afterEach, beforeEach, inject } from "vitest"

import { FixtureMemoryFS, type PgliteFixture } from "../../test/pglite-fixture"
import { Database, DatabaseError, type DatabaseApi } from "../platform/DatabaseLive"
import { makeDatabaseFromInstance } from "./DatabasePgliteLive"
import { makeReadHorizonMemo, ReadHorizonMemo } from "../services/retention/RetentionService"

declare module "vitest" {
	interface ProvidedContext {
		pgliteSnapshot: string
	}
}

// The post-migration data directory, read once per worker process and shared by
// every instance it creates. The vitest globalSetup guarantees it exists before
// any worker starts; a missing file means this module was loaded outside the
// suite's own config, which is a wiring bug rather than something to paper over.
// SAFETY: globalSetup serializes this exact internal type into the engine/version-keyed fixture.
const SNAPSHOT = deserialize(readFileSync(inject("pgliteSnapshot"))) as PgliteFixture

/**
 * Per-test embedded Postgres. Each call creates a fresh in-memory PGlite
 * instance restored from the pre-migrated snapshot, so the schema is already
 * there and no migration or tar parsing runs per test. FixtureMemoryFS copies
 * each file into a new filesystem; no live database is reused. The same
 * instance backs the raw-SQL helpers below — PGlite is single-connection, so
 * there is no second connection to the DB.
 */
export interface TestDb {
	readonly pglite: PGlite
	readonly layer: Layer.Layer<Database>
	readonly close: () => Promise<void>
}

/**
 * Reject a bound `Date`.
 *
 * A raw `sql` template binding one reached production and stalled the error tick
 * for 25 hours, because PGlite serialized it happily and the tests passed. There
 * is no legitimate `Date` param: timestamptz columns are `PG.timestamptzMillis`
 * and encode their own values, so a `Date` in the param array always means a raw
 * `sql` fragment with no column type behind it. Use `msToSqlTimestamp` there.
 */
const assertNoDateParams = (sql: string, params: unknown[] | undefined): void => {
	const index = Arr.findFirstIndex(params ?? [], (param) => param instanceof Date)
	if (Option.isNone(index)) return
	throw new Error(
		`Bound a Date as param $${Num.increment(index.value)}: raw \`sql\` fragments have no column type to serialize it. ` +
			`Interpolate an ISO string (msToSqlTimestamp) into raw \`sql\` templates instead.\n${sql}`,
	)
}

/**
 * PGlite with the guard applied to `query`. `@effect/sql-pglite` sends every
 * statement through it, BEGIN and COMMIT included, so transactions are covered
 * without wrapping `pglite.transaction`, which it never calls.
 */
const withDateParamGuard = <T extends object>(client: T): T =>
	new Proxy(client, {
		get(target, property) {
			// SAFETY: a Proxy get trap receives a key for its target; indexed access preserves
			// the target's own property type while the runtime branch below validates callability.
			const value = target[property as keyof T]
			if (typeof value !== "function") return value
			if (property === "query") {
				return (sql: string, params?: unknown[], ...rest: unknown[]) => {
					assertNoDateParams(sql, params)
					const result: unknown = value.call(target, sql, params, ...rest)
					return result
				}
			}
			const bound: unknown = value.bind(target)
			return bound
		},
	})

/**
 * `startParams` are appended to PGlite's own Postgres arguments. PGlite is one
 * backend, so the only way to hold a row lock the code under test does not own
 * is a prepared transaction, which needs `-c max_prepared_transactions=1`.
 */
export const createTestDb = (track?: TestDb[], startParams: ReadonlyArray<string> = []): TestDb => {
	const pglite = new PGlite({
		fs: new FixtureMemoryFS(SNAPSHOT),
		startParams: [...PGlite.defaultStartParams, ...startParams],
	})
	// Building the layer twice over the same DB is legitimate (tests that provide
	// makeLayer twice to simulate concurrent service instances). Restoring the
	// snapshot is the constructor's job and happens once, so both builds just wait
	// on the same readiness promise.
	const layer = Layer.effect(
		Database,
		Effect.gen(function* () {
			yield* Effect.promise(() => pglite.waitReady)
			// The raw instance stays on `TestDb.pglite` for executeSql/queryFirstRow —
			// those are test fixtures writing their own SQL, not the app's write path.
			// A database that cannot be built over a ready PGlite is a harness defect.
			return yield* makeDatabaseFromInstance(withDateParamGuard(pglite)).pipe(Effect.orDie)
		}),
	)
	const db: TestDb = {
		pglite,
		layer,
		close: () => pglite.close(),
	}
	track?.push(db)
	return db
}

/**
 * Reuse a migrated database between sequential row-only histories. Most tables
 * are untouched. A heap with no pages cannot contain rows, so avoid rebuilding
 * all its indexes on every reset. Include owners of sequences even if a test
 * advanced the sequence without inserting a row.
 */
export const makeReusableTestDb = () => {
	const db = createTestDb()
	const fresh = Effect.promise(async () => {
		const { rows } = await db.pglite.query<{ readonly name: string }>(`
			SELECT c.oid::regclass::text AS name
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
				AND c.relkind = 'r' AND c.relname <> '_effect_orm_migrations'
				AND (pg_relation_size(c.oid) > 0 OR EXISTS (
					SELECT 1 FROM pg_depend d JOIN pg_class seq ON seq.oid = d.objid
					WHERE d.refobjid = c.oid AND d.classid = 'pg_class'::regclass
						AND d.refclassid = 'pg_class'::regclass AND seq.relkind = 'S'
						AND d.deptype IN ('a', 'i')
				))
		`)
		if (rows.length > 0) {
			const tables = Arr.join(
				Arr.map(rows, (row) => row.name),
				", ",
			)
			await db.pglite.exec(`truncate ${tables} restart identity cascade`)
		}
		return db
	})
	return { db, fresh } as const
}

const edgeCaches = new WeakMap<TestDb, Layer.Layer<EdgeCacheService>>()

/**
 * Opt in once per sequential suite that only changes rows. The first harness in
 * each test gets the restored database with empty tables and a new edge cache.
 * Extra harnesses still get independent databases. Use createTestDb directly
 * for DDL, connection state, or tests that close the database themselves.
 */
export const useFreshTestDb = () => {
	let reusable: ReturnType<typeof makeReusableTestDb> | undefined
	const extra: TestDb[] = []
	let taken = false
	beforeEach(async ({ task }) => {
		if (task.concurrent) throw new Error("useFreshTestDb requires sequential tests")
		if (taken && reusable !== undefined) {
			await Effect.runPromise(reusable.fresh)
			edgeCaches.delete(reusable.db)
			taken = false
		}
	})
	afterEach(() => cleanupTestDbs(extra))
	afterAll(() => reusable?.db.close())

	return () => {
		if (taken) return createTestDb(extra)
		reusable ??= makeReusableTestDb()
		taken = true
		return reusable.db
	}
}

/** An in-memory edge cache, a new one for each layer build it is provided to. */
/** A read horizon memo of its own for each layer build, as each isolate has one. */
export const TestReadHorizonMemoLive = Layer.sync(ReadHorizonMemo, makeReadHorizonMemo)

export const TestEdgeCacheLive: Layer.Layer<EdgeCacheService> = Layer.sync(EdgeCacheService, () =>
	makeEdgeCacheService(makeMemoryBackend()),
)

/**
 * The in-memory edge cache of `db`: one per test database, shared by every service instance
 * built over it, the way isolates over one database share the real one.
 */
export const testEdgeCache = (db: TestDb): Layer.Layer<EdgeCacheService> => {
	const known = edgeCaches.get(db)
	if (known !== undefined) return known
	const created = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(makeMemoryBackend()))
	edgeCaches.set(db, created)
	return created
}

export interface SwitchableDatabaseState {
	down: boolean
	stalled: boolean
	calls: number
	/** Runs once a call has its result, before the caller gets it. */
	afterCall: ((call: number) => Effect.Effect<void>) | undefined
}

/**
 * A `Database` over `db` that counts its calls and fails them while `down` is set, for a
 * service that must answer from a cache or outlive a failed read.
 */
export const makeSwitchableDatabase = (db: TestDb) => {
	const state: SwitchableDatabaseState = { down: false, stalled: false, calls: 0, afterCall: undefined }
	const layer = Layer.effect(
		Database,
		Effect.map(Database, (real): DatabaseApi => ({
			execute: (fn) => {
				state.calls = Num.increment(state.calls)
				const call = state.calls
				if (state.stalled) return Effect.never
				return state.down
					? Effect.fail(new DatabaseError({ message: "database unavailable", cause: "test" }))
					: Effect.tap(real.execute(fn), () => state.afterCall?.(call) ?? Effect.void)
			},
		})),
	).pipe(Layer.provide(db.layer))
	return { layer, state }
}

const decodeQueryText = Schema.decodeUnknownSync(Schema.String)

/**
 * A tracer recording `Database.execute` spans. `verbs()` lists the leading keyword
 * of every statement those calls ran, in order, read from `db.query.text`.
 */
export const makeStatementRecorder = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	/** Every statement those calls ran, in order, trimmed. */
	const statements = () => {
		const pgSpans = Arr.filter(spans, (span) => span.attributes.get("db.system.name") === "postgresql")
		return Arr.map(
			Arr.flatMap(pgSpans, (span) =>
				Str.split(";\n")(decodeQueryText(span.attributes.get("db.query.text"))),
			),
			Str.trim,
		)
	}
	const verbs = () =>
		Arr.map(statements(), (statement) => Str.toUpperCase(Arr.headNonEmpty(Str.split(/\s+/)(statement))))
	return { tracer, verbs, statements }
}

export const cleanupTestDbs = async (dbs: TestDb[]): Promise<void> => {
	for (const db of dbs.splice(0, dbs.length)) {
		await db.close().catch(() => {})
	}
}

/** Raw SQL against the test instance. Placeholders are Postgres-style ($1, $2, …). */
export const executeSql = async (db: TestDb, sql: string, params: unknown[] = []): Promise<void> => {
	await db.pglite.query(sql, params)
}

/**
 * An integration source for a fixture row to point at through `source_id`, as the integration's
 * connect flow creates it. Resolves to its id.
 */
export const insertTestSource = async (
	db: TestDb,
	source: {
		readonly orgId: string
		readonly platform: string
		readonly name?: string
		readonly id?: string
	},
): Promise<string> => {
	const id = source.id ?? SecureRandom.uuidV4Unsafe()
	await db.pglite.query(
		`INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 'integration', now(), now())`,
		[id, source.orgId, source.name ?? source.platform, source.platform],
	)
	return id
}

export const queryFirstRow = async <T>(
	db: TestDb,
	sql: string,
	params: unknown[] = [],
): Promise<T | undefined> => {
	const result = await db.pglite.query<T>(sql, params)
	return result.rows[0]
}
