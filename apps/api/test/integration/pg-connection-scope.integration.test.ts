import { assert, describe, it } from "@effect/vitest"
import { makeMaplePgClient } from "@maple/db/client"
import * as Orm from "@maple-dev/effect-orm/database"
import { Number as Num, DateTime, Effect, Schema, Tracer, Array as Arr, String as Str } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { forkRequestScoped } from "@maple/backend-platform/fork-request-scoped"
import {
	makePgConnectionScope,
	MAX_CONNECTIONS,
	PgConnectionScope,
	withPgConnectionScopeOf,
} from "@maple/backend-platform/pg-connection-scope"
import { isPostgresConnectionError, postgresErrorType } from "@maple/backend-platform/postgres-errors"

const Count = Schema.Struct({ n: Schema.Number })

/**
 * These assertions are the reason this suite exists. The unit tests replace the
 * client with a fake, so they can only prove the scope calls `openClient` once —
 * not that one real TCP connection serves the whole request. Here the proof
 * comes from the server: a separate admin connection counts backends in
 * `pg_stat_activity`.
 */
const PG_URL = process.env.MAPLE_TEST_PG_URL

/** Admin connection targets `postgres`, so its own backend never pollutes the count. */
const adminUrlFor = (url: string): { admin: string; database: string } => {
	const parsed = new URL(url)
	const database = Str.replace(/^\//, "")(parsed.pathname)
	parsed.pathname = "/postgres"
	return { admin: parsed.toString(), database }
}

const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

const dbSpans = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
	Arr.filter(spans, (span) => span.attributes.get("db.system.name") === "postgresql")

/**
 * `describe.skipIf` still evaluates the body, so the setup below needs a URL it
 * can parse even when the suite is skipped. Nothing below dials until a test
 * runs, so the placeholder never reaches the network.
 */
const PLACEHOLDER_URL = "postgres://skipped:skipped@127.0.0.1:1/skipped"

describe.skipIf(PG_URL === undefined)("PgConnectionScope against a real Postgres", () => {
	const url = PG_URL ?? PLACEHOLDER_URL
	const { admin: adminUrl, database } = adminUrlFor(url)
	/**
	 * Backends currently open against the test database, excluding the admin's own.
	 *
	 * One admin connection per count, opened and closed around the query: it
	 * targets the `postgres` database, so it is never one of the backends being
	 * counted, and holding it open across the suite would be a second long-lived
	 * connection to reason about in a suite about connection lifetime.
	 */
	const backends = async (): Promise<number> => {
		const rows = await Effect.runPromise(
			Effect.scoped(
				Effect.flatMap(
					makeMaplePgClient(adminUrl, { maxConnections: 1, connectTimeoutSeconds: 10 }),
					(client) =>
						client.unsafe<{ n: number }>(
							"select count(*)::int as n from pg_stat_activity where datname = $1",
							[database],
						),
				),
			).pipe(Effect.provide(Reactivity.layer)),
		)
		return rows[0]?.n ?? 0
	}

	/**
	 * Every assertion here is a DELTA against a baseline sampled at the start of
	 * the test, never an absolute count. The docker Postgres these run against is
	 * shared — a dev server or a previous run can hold tens of backends on the
	 * same database — and an absolute count turns that into a spurious failure
	 * about connection scoping.
	 */
	const settle = async (): Promise<number> => {
		let previous = await backends()
		for (let attempt = 0; attempt < 30; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 100))
			const n = await backends()
			if (n === previous) return n
			previous = n
		}
		return previous
	}

	/** Wait for the scope's own backends to reach `expected`, ignoring ambient ones. */
	const waitForDelta = async (baseline: number, expected: number): Promise<number> => {
		for (let attempt = 0; attempt < 50; attempt++) {
			const delta = (await backends()) - baseline
			if (delta === expected) return delta
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		return (await backends()) - baseline
	}

	it("serves many sequential executes from a single backend, and releases it on close", async () => {
		{
			const baseline = await settle()
			const scope = makePgConnectionScope(url)

			// Sampled AFTER each execute, not inside it: the pool is lazy, so before
			// the first statement runs there is legitimately no connection yet.
			const observed: Array<number> = []
			try {
				for (let i = 0; i < 5; i++) {
					await Effect.runPromise(scope.run((db) => db.execute(Orm.sql`select 1 as one`)))
					observed.push((await backends()) - baseline)
				}
			} finally {
				await Effect.runPromise(scope.close)
			}

			// The claim this rests on: five SEQUENTIAL executes, one connection. Each of
			// these used to be its own handshake and its own outbound slot. Raising the
			// pool ceiling does not change this — node-postgres opens a second socket
			// only when a second statement is actually in flight.
			assert.deepStrictEqual(observed, [1, 1, 1, 1, 1])
			assert.strictEqual(await waitForDelta(baseline, 0), 0)
		}
		{
			// bounds concurrent executes by the pool ceiling and does not cross-attribute their SQL
			const baseline = await settle()
			const scope = makePgConnectionScope(url)
			const { spans, tracer } = makeRecordingTracer()

			await Effect.runPromise(
				Effect.all(
					[
						scope.run((db) => db.query(Orm.sql`select 'alpha_marker' as tag`)),
						scope.run((db) => db.query(Orm.sql`select 'beta_marker' as tag`)),
					],
					{ concurrency: 2 },
				).pipe(Effect.withTracer(tracer)),
			)

			const backendsDuring = (await backends()) - baseline

			// The real test of the per-call statement collector. Drizzle fixes its
			// logger at construction, so the logger reads the collector off the calling
			// fiber; a single shared collector would put both statements on whichever
			// span looked last. The unit suite can only assert the calls see different
			// collectors; this asserts the consequence that actually matters.
			const texts = Arr.map(dbSpans(spans), (span) => {
				const text = span.attributes.get("db.query.text")
				return typeof text === "string" ? text : ""
			})
			assert.strictEqual(texts.length, 2)
			const alpha = Arr.filter(texts, (text) => Str.includes("alpha_marker")(text))
			const beta = Arr.filter(texts, (text) => Str.includes("beta_marker")(text))
			assert.strictEqual(alpha.length, 1)
			assert.strictEqual(beta.length, 1)
			assert.notInclude(alpha[0], "beta_marker")
			assert.notInclude(beta[0], "alpha_marker")

			// This asserted exactly 1 while the pool was capped at 1, which is the cap
			// that serialized cron ticks behind a single connection. The contract now is
			// a CEILING, not serialization: concurrent statements may open up to
			// `MAX_CONNECTIONS` and no more. How many of the two land together is a race
			// between them, so the lower bound is 1, not 2.
			assert.isAtLeast(backendsDuring, 1)
			assert.isAtMost(backendsDuring, MAX_CONNECTIONS)

			await Effect.runPromise(scope.close)
			assert.strictEqual(await waitForDelta(baseline, 0), 0)
		}
		{
			// overlaps concurrent statements instead of serializing them
			// The regression this whole change exists for. With the pool capped at 1,
			// four 300ms statements queue head-to-tail and take ~1.2s; a cron tick issuing
			// thousands is what took `SELECT actors` from p50 928ms to 5687ms in
			// production. Overlap is read from the server's own clock: wall time also
			// counts four cold handshakes, which on a slow CI runner alone blew a budget.
			const baseline = await settle()
			const scope = makePgConnectionScope(url)
			const concurrency = 4

			const results = await Effect.runPromise(
				Effect.all(
					Array.from({ length: concurrency }, () =>
						scope.run((db) =>
							db.query(
								Orm.sql`select (extract(epoch from statement_timestamp()) * 1000)::float8 as started_ms, pg_sleep(1), (extract(epoch from clock_timestamp()) * 1000)::float8 as ended_ms`,
								Schema.Struct({ started_ms: Schema.Number, ended_ms: Schema.Number }),
							),
						),
					),
					{ concurrency },
				),
			)
			const windows = Arr.map(results, (rows) => rows[0])

			// Serialized, each statement starts after the previous one ended. Overlapped,
			// every statement is running at once: the last start precedes the first end.
			const lastStart = Num.ReducerMax.combineAll(Arr.map(windows, (w) => w.started_ms))
			const firstEnd = Num.ReducerMin.combineAll(Arr.map(windows, (w) => w.ended_ms))
			assert.isBelow(lastStart, firstEnd)
			assert.isAtMost((await backends()) - baseline, MAX_CONNECTIONS)

			await Effect.runPromise(scope.close)
			assert.strictEqual(await waitForDelta(baseline, 0), 0)
		}
	})

	it("runs a transaction and lets queued executes through beside it", async () => {
		{
			const baseline = await settle()
			const scope = makePgConnectionScope(url)
			const table = `scope_txn_${DateTime.nowUnsafe().epochMilliseconds}`

			await Effect.runPromise(
				scope.run((db) =>
					db.execute(Orm.sql`create table ${Orm.sql.identifier(table)} (id int primary key)`),
				),
			)

			// A transaction pins whichever connection it runs on for its whole duration.
			// Anything issued alongside it must still complete rather than deadlock —
			// the risk originally flagged when the pool was fixed at one, and still worth
			// holding now that the ceiling lets the sibling take its own connection.
			const [, queued] = await Effect.runPromise(
				Effect.all(
					[
						scope.run((db) =>
							db.transaction(
								Effect.gen(function* () {
									yield* db.execute(
										Orm.sql`insert into ${Orm.sql.identifier(table)} (id) values (1)`,
									)
									yield* db.execute(
										Orm.sql`insert into ${Orm.sql.identifier(table)} (id) values (2)`,
									)
								}),
							),
						),
						scope.run((db) => db.query(Orm.sql`select 'queued' as tag`)),
					],
					{ concurrency: 2 },
				),
			)

			assert.isDefined(queued)
			const rows = await Effect.runPromise(
				scope.run((db) =>
					db.query(Orm.sql`select count(*)::int as n from ${Orm.sql.identifier(table)}`, Count),
				),
			)
			assert.strictEqual(rows[0]?.n, 2)
			assert.isAtMost((await backends()) - baseline, MAX_CONNECTIONS)

			await Effect.runPromise(
				scope.run((db) => db.execute(Orm.sql`drop table ${Orm.sql.identifier(table)}`)),
			)
			await Effect.runPromise(scope.close)
			assert.strictEqual(await waitForDelta(baseline, 0), 0)
		}
		{
			// lets a statement wait for a busy pool longer than the dial bound
			// A pool-level connect bound would fail a fan-out wider than the pool as
			// "timeout exceeded when trying to connect" against a healthy server. The
			// driver bounds each connection's dial instead; the queue waits.
			const dialBoundSeconds = 0.3
			const scope = makePgConnectionScope(url, undefined, {
				openClient: (options) =>
					makeMaplePgClient(url, {
						...options,
						maxConnections: 1,
						connectTimeoutSeconds: dialBoundSeconds,
					}),
			})

			const results = await Effect.runPromiseExit(
				Effect.all(
					[
						scope.run((db) => db.execute(Orm.sql`select pg_sleep(0.8)`)),
						scope.run((db) => db.query(Orm.sql`select 'waited' as tag`)),
					],
					{ concurrency: 2 },
				),
			)

			await Effect.runPromise(scope.close)
			assert.isTrue(results._tag === "Success", "the queued statement timed out waiting for the pool")
		}
	})

	it("reports a COMMIT the server rejects as a DatabaseError, not a defect", async () => {
		// A deferred foreign key is checked
		// only there, so every statement succeeds and the commit fails.
		const scope = makePgConnectionScope(url)
		const parent = `scope_commit_parent_${DateTime.nowUnsafe().epochMilliseconds}`
		const child = `scope_commit_child_${DateTime.nowUnsafe().epochMilliseconds}`
		const { spans, tracer } = makeRecordingTracer()
		try {
			await Effect.runPromise(
				scope.run((db) =>
					db.execute(Orm.sql`create table ${Orm.sql.identifier(parent)} (id int primary key)`),
				),
			)
			await Effect.runPromise(
				scope.run((db) =>
					db.execute(
						Orm.sql`create table ${Orm.sql.identifier(child)} (parent_id int references ${Orm.sql.identifier(parent)} (id) deferrable initially deferred)`,
					),
				),
			)

			const error = await Effect.runPromise(
				scope
					.run((db) =>
						db.transaction(
							db.execute(
								Orm.sql`insert into ${Orm.sql.identifier(child)} (parent_id) values (1)`,
							),
						),
					)
					.pipe(Effect.flip, Effect.withTracer(tracer)),
			)

			assert.strictEqual(error._tag, "@maple/backend/lib/DatabaseError")
			assert.strictEqual(postgresErrorType(error), "23503")
			assert.isFalse(isPostgresConnectionError(error))
			assert.strictEqual(dbSpans(spans).at(-1)?.attributes.get("error.type"), "23503")
		} finally {
			await Effect.runPromise(
				scope
					.run((db) => db.execute(Orm.sql`drop table if exists ${Orm.sql.identifier(child)}`))
					.pipe(Effect.ignore),
			)
			await Effect.runPromise(
				scope
					.run((db) => db.execute(Orm.sql`drop table if exists ${Orm.sql.identifier(parent)}`))
					.pipe(Effect.ignore),
			)
			await Effect.runPromise(scope.close)
		}

		// lands a DB write forked just before the response
		// The API worker's nesting: the request Scope closes inside the connection
		// scope. node-postgres checks a client out on a later tick, so without
		// draining, the forked statement was still queued when the request Scope
		// interrupted it and never ran — with or without a warm connection.
		const setup = makePgConnectionScope(url)
		const table = `scope_fork_${DateTime.nowUnsafe().epochMilliseconds}`
		await Effect.runPromise(
			setup.run((db) => db.execute(Orm.sql`create table ${Orm.sql.identifier(table)} (tag text)`)),
		)
		try {
			for (const warm of [false, true]) {
				const tag = warm ? "warm" : "cold"
				const scope = makePgConnectionScope(url)
				const write = Effect.gen(function* () {
					const current = yield* PgConnectionScope
					yield* current!.run((db) =>
						db.execute(Orm.sql`insert into ${Orm.sql.identifier(table)} values (${tag})`),
					)
				})
				await Effect.runPromise(
					withPgConnectionScopeOf(
						scope,
						Effect.scoped(
							Effect.gen(function* () {
								if (warm) {
									const current = yield* PgConnectionScope
									yield* current!.run((db) => db.execute(Orm.sql`select 1`))
								}
								yield* forkRequestScoped(write)
								return "response"
							}),
						),
					),
				)
				const rows = await Effect.runPromise(
					setup.run((db) =>
						db.query(
							Orm.sql`select count(*)::int as n from ${Orm.sql.identifier(table)} where tag = ${tag}`,
							Count,
						),
					),
				)
				assert.strictEqual(rows[0]?.n, 1, `${tag} fork did not land`)
			}
		} finally {
			await Effect.runPromise(
				setup.run((db) => db.execute(Orm.sql`drop table ${Orm.sql.identifier(table)}`)),
			)
			await Effect.runPromise(setup.close)
		}
	})

	it("classifies a refused connection as a connection error on a real socket", async () => {
		{
			// Port 1 is refused immediately. This closes the loop on postgres-errors.ts,
			// which the unit suite only exercises against hand-built error objects, and
			// is the diagnostic that replaced the connect/query duration split.
			const scope = makePgConnectionScope("postgres://maple:maple@127.0.0.1:1/never")
			const { spans, tracer } = makeRecordingTracer()

			// `flip` makes the expected failure the success channel, typed as the
			// `DatabaseError` the scope absorbs the driver's refusal into.
			const error = await Effect.runPromise(
				scope.run((db) => db.execute(Orm.sql`select 1`)).pipe(Effect.flip, Effect.withTracer(tracer)),
			)

			assert.isDefined(postgresErrorType(error))
			assert.isTrue(isPostgresConnectionError(error))
			const [span] = dbSpans(spans)
			assert.isDefined(span)
			assert.strictEqual(span.attributes.get("db.connect.failed"), true)
			assert.isDefined(span.attributes.get("error.type"))

			await Effect.runPromise(scope.close)
		}
		{
			// opens one connection for a whole fan-out against an unreachable origin
			// The production shape this exists for: a request whose branches all miss
			// the org-config memo, against an origin that cannot be reached. Each branch
			// must reuse the scope's one pool rather than creating its own — an
			// unreachable origin should cost one connection attempt's worth of outbound
			// slot, not N.
			//
			// Real clients, counted: `openClient` wraps the production constructor rather
			// than replacing it, so this measures the same code path the unit test fakes.
			let creations = 0
			const scope = makePgConnectionScope("postgres://maple:maple@127.0.0.1:1/never", undefined, {
				// The seam forwards the production options rather than inventing its own,
				// so this measures the same client the request path builds.
				openClient: (options) => {
					creations += 1
					return makeMaplePgClient("postgres://maple:maple@127.0.0.1:1/never", options)
				},
			})

			// Sequential on purpose: a concurrent version would pass trivially. The case
			// that matters is the branch arriving after the previous failure resolved,
			// which must not decide to start over with a new pool.
			const results: Array<"ok" | "rejected"> = []
			for (let i = 0; i < 10; i++) {
				results.push(
					await Effect.runPromise(scope.run((db) => db.execute(Orm.sql`select 1`)))
						.then(() => "ok" as const)
						.catch(() => "rejected" as const),
				)
			}

			assert.deepStrictEqual(
				results,
				Array.from({ length: 10 }, () => "rejected" as const),
			)
			assert.strictEqual(creations, 1)

			await Effect.runPromise(scope.close)
		}
	})
})
