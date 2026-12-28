// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Schema, String as Str, Array as Arr } from "effect"
import {
	MAX_RAW_SQL_CELL_LENGTH,
	MAX_RAW_SQL_LENGTH,
	MAX_RAW_SQL_RESULT_BYTES,
	MAX_RAW_SQL_RESULT_ROWS,
} from "@maple/domain/raw-sql"
import { RawSqlValidationError } from "@maple/domain/http/query-engine"
import { escapeHiddenSemicolons, makeExecuteRawSql, prepareRawSql, prepareRawSqlChecks } from "./raw-sql"
import { OrgId } from "@maple/domain"

const baseInput = {
	orgId: OrgId.make("org_abc"),
	startTime: "2026-05-14 00:00:00",
	endTime: "2026-05-14 06:00:00",
	granularitySeconds: 60,
	workload: "interactive" as const,
}

const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined
	return Option.getOrElse(Exit.findErrorOption(exit), () => Cause.squash(exit.cause))
}

const prepareOk = (sql: string) => prepareRawSql({ ...baseInput, sql })

const prepareFail = (sql: string, workload: "interactive" | "alert" = "interactive") =>
	Effect.gen(function* () {
		const exit = yield* Effect.exit(prepareRawSql({ ...baseInput, sql, workload }))
		const error = getError(exit)
		if (!Schema.is(RawSqlValidationError)(error)) {
			throw new Error(`expected RawSqlValidationError, got: ${String(error)}`)
		}
		return error
	})

it.effect("asks one alert query over many windows, each for itself", () =>
	Effect.gen(function* () {
		const windows = Arr.makeBy(150, (index) => ({
			atSeconds: index,
			startTime: `start ${index}`,
			endTime: `end ${index}`,
		}))
		const sql = "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"
		const { orgId, granularitySeconds } = baseInput
		const [first, second, ...rest] = yield* prepareRawSqlChecks(
			{ sql, orgId, granularitySeconds },
			windows,
		)
		assert.lengthOf(rest, 0)
		assert.lengthOf(Str.split("UNION ALL")(first ?? ""), 100)
		assert.lengthOf(Str.split("UNION ALL")(second ?? ""), 50)
		const last = Str.split("UNION ALL")(second ?? "")[49] ?? ""
		assert.include(last, "SELECT 149 AS maple_check, *")
		assert.include(last, "toDateTime('start 149')")
		assert.include(last, "toDateTime('end 149')")
		assert.include(last, "OrgId = 'org_abc'")
		assert.notInclude(last, "maple_check_start")
	}),
)

describe("prepareRawSql", () => {
	it.effect("rejects SQL missing $__orgFilter", () =>
		Effect.gen(function* () {
			{
				const error = yield* prepareFail("SELECT 1 FROM Logs")
				assert.strictEqual(error.code, "MissingOrgFilter")
			}
			{
				// expands every $__timeFilter across UNION branches with both comparisons
				const branch = (t: string) =>
					`SELECT ServiceName, count() n FROM ${t} WHERE $__orgFilter AND $__timeFilter(TimeUnix) GROUP BY 1`
				const prepared = yield* prepareOk(
					`${branch("metrics_histogram")} UNION ALL ${branch("metrics_sum")} UNION ALL ${branch("metrics_gauge")} ORDER BY n DESC LIMIT 15`,
				)
				assert.strictEqual(
					Arr.fromIterable(
						Str.matchAll(/TimeUnix >= toDateTime\('2026-05-14 00:00:00'\)/g)(prepared.sql),
					).length,
					3,
				)
				assert.strictEqual(
					Arr.fromIterable(
						Str.matchAll(/TimeUnix <= toDateTime\('2026-05-14 06:00:00'\)/g)(prepared.sql),
					).length,
					3,
				)
				assert.include(prepared.sql, "FROM metrics_gauge")
			}
			{
				// prunes only spans outside every rolling quantile and sample predicate
				const sql = `SELECT if(prev >= 1, cur / prev, 0) AS value, samples FROM (
				SELECT quantileIf(0.95)(Duration / 1000000, Timestamp >= now() - INTERVAL 1 HOUR) AS cur,
				quantileIf(0.95)(Duration / 1000000, Timestamp >= now() - INTERVAL 2 HOUR AND Timestamp < now() - INTERVAL 1 HOUR) AS prev,
				countIf(Timestamp >= now() - INTERVAL 1 HOUR) AS samples
				FROM traces WHERE ServiceName = 'api' AND SpanName = 'get'
				AND (Timestamp >= now() - INTERVAL 2 HOUR OR $__timeFilter(Timestamp)) AND $__orgFilter)`
				const prepare = (query: string, wholeRange = true) =>
					prepareRawSql({
						...baseInput,
						granularitySeconds: 21600,
						sql: query,
						workload: "alert",
						wholeRange,
					})
				const optimized = yield* prepare(sql)
				assert.include(optimized.sql, "INTERVAL 2 HOUR) AND (OrgId = 'org_abc')")
				assert.include(optimized.sql, "quantileIf(0.95)(Duration / 1000000")
				assert.notInclude(optimized.sql, " OR ")
				const padding = Str.repeat(MAX_RAW_SQL_LENGTH - sql.length)(" ")
				const padded = yield* prepare(Str.replace("SELECT", "SELECT" + padding)(sql))
				assert.strictEqual(Str.replace(padding, "")(padded.sql), optimized.sql)
				const literal = "'get  /api?id=1 HOUR OR $__timeFilter(Timestamp)'"
				const quoted = Str.replace("'get'", literal)(sql)
				const withLiteral = yield* prepare(quoted)
				assert.include(withLiteral.sql, literal)
				assert.include(withLiteral.sql, "INTERVAL 2 HOUR) AND (OrgId = 'org_abc')")
				const spaced = yield* prepare(
					Str.replace("OR $__timeFilter(Timestamp))", "OR $__timeFilter( Timestamp ))")(quoted),
				)
				assert.include(spaced.sql, literal)
				assert.include(spaced.sql, "HOUR OR (Timestamp >=")
				assert.notInclude(
					(yield* prepare(Str.replace("1 HOUR) AS prev", "3 HOUR) AS prev")(sql))).sql,
					" OR ",
				)
				assert.include((yield* prepare(sql, false)).sql, " OR ")
				assert.include(
					(yield* prepareRawSql({ ...baseInput, sql, workload: "alert", wholeRange: true })).sql,
					" OR ",
				)
				yield* Effect.forEach(
					[
						Str.replace("2 HOUR OR", "1 HOUR OR")(sql),
						Str.replace("1 HOUR) AS samples", "3 HOUR) AS samples")(sql),
						Str.replace("1 HOUR) AS cur", "7 HOUR) AS cur")(sql),
						Str.replace("2 HOUR AND", "3 HOUR AND")(sql),
						Str.replace("2 HOUR AND", "1.5 HOUR AND")(sql),
						Str.replace("2 HOUR OR", "00002 HOUR OR")(sql),
						Str.replace("AS cur", "AS cur /* keep */")(sql),
						Str.replace("AS samples", "AS samples, count() AS total")(sql),
					],
					(query) => Effect.map(prepare(query), (prepared) => assert.include(prepared.sql, " OR ")),
				)
			}
			{
				// requires a time filter for alerts only
				yield* prepareOk("SELECT 1 FROM Logs WHERE $__orgFilter")
				const error = yield* prepareFail("SELECT 1 FROM Logs WHERE $__orgFilter", "alert")
				assert.strictEqual(error.code, "InvalidMacro")
			}
			{
				// validates length and granularity
				assert.strictEqual((yield* prepareFail("")).code, "ResourceLimit")
				assert.strictEqual(
					(yield* prepareFail(`SELECT '${Str.repeat(MAX_RAW_SQL_LENGTH)("x")}' WHERE $__orgFilter`))
						.code,
					"ResourceLimit",
				)
				const exit = yield* Effect.exit(
					prepareRawSql({
						...baseInput,
						granularitySeconds: Number.NaN,
						sql: "SELECT 1 WHERE $__orgFilter",
					}),
				)
				assert.instanceOf(getError(exit), RawSqlValidationError)
			}
			{
				// rejects multiple statements but ignores semicolons inside strings
				assert.strictEqual(
					(yield* prepareFail("SELECT 1 WHERE $__orgFilter; SELECT 2")).code,
					"MultipleStatements",
				)
				const result = yield* prepareOk("SELECT 'a;b' AS value WHERE $__orgFilter")
				assert.include(result.sql, "'a\\x3Bb'")
			}

			// Tinybird splits the request text on every `;`, so none may reach it inside a literal or comment.
			{
				// sends no semicolon inside strings or comments to the warehouse
				const result = yield* prepareOk(
					"SELECT arrayStringConcat(['x', 'y'], '; ') AS joined, 'it''s;', 'b\\';c' /* a;b */ FROM traces WHERE $__orgFilter -- c;d\n;",
				)
				assert.notInclude(result.sql, ";")
				assert.include(result.sql, "'\\x3B '")
				assert.include(result.sql, "'it''s\\x3B'")
				assert.include(result.sql, "'b\\'\\x3Bc'")
				assert.include(result.sql, "/* a b */")
				assert.include(result.sql, "-- c d")
			}
		}),
	)

	it("leaves quoted identifiers and plain SQL as written", () => {
		assert.strictEqual(escapeHiddenSemicolons('SELECT `a;b`, "c;d"'), 'SELECT `a;b`, "c;d"')
		assert.strictEqual(escapeHiddenSemicolons("SELECT 1"), "SELECT 1")
	})

	for (const keyword of [
		"INSERT",
		"UPDATE",
		"DELETE",
		"DROP",
		"ALTER",
		"TRUNCATE",
		"RENAME",
		"ATTACH",
		"DETACH",
		"CREATE",
		"GRANT",
		"REVOKE",
		"OPTIMIZE",
		"SYSTEM",
		"KILL",
	]) {
		it.effect(`rejects deny-listed keyword ${keyword}`, () =>
			Effect.gen(function* () {
				const error = yield* prepareFail(`${keyword} TABLE Logs WHERE $__orgFilter`)
				assert.strictEqual(error.code, "DisallowedStatement")
			}),
		)
	}

	it.effect("accepts SELECT/WITH and rejects other query forms", () =>
		Effect.gen(function* () {
			yield* prepareOk("SELECT 1 WHERE $__orgFilter")
			yield* prepareOk("WITH 1 AS value SELECT value WHERE $__orgFilter")
			assert.strictEqual(
				(yield* prepareFail("EXPLAIN SELECT 1 WHERE $__orgFilter")).code,
				"DisallowedStatement",
			)

			{
				// validates and expands macros
				assert.strictEqual(
					(yield* prepareFail(
						"SELECT $__bogus FROM Logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					)).code,
					"UnresolvedMacro",
				)
				assert.strictEqual(
					(yield* prepareFail("SELECT 1 FROM Logs WHERE $__orgFilter AND $__timeFilter(1 OR 1=1)"))
						.code,
					"InvalidMacro",
				)

				const result = yield* prepareOk(
					"SELECT toStartOfInterval(Timestamp, INTERVAL $__interval_s SECOND) AS bucket FROM Logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				)
				assert.include(result.sql, "OrgId = 'org_abc'")
				assert.include(result.sql, "toDateTime('2026-05-14 00:00:00')")
				assert.include(result.sql, "toDateTime('2026-05-14 06:00:00')")
				assert.include(result.sql, "INTERVAL 60 SECOND")
				assert.match(result.sql, /^SELECT \* FROM \(/)
				assert.match(result.sql, /LIMIT 1001\s*$/)
			}
			{
				// expands $__timeGroup into a bucketing expression
				const result = yield* prepareOk(
					"SELECT $__timeGroup(Timestamp) AS bucket, count() AS value FROM Logs WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket",
				)
				assert.include(result.sql, "toStartOfInterval(Timestamp, INTERVAL 60 SECOND) AS bucket")
				assert.notInclude(result.sql, "$__timeGroup")
			}
			{
				// rejects a non-identifier $__timeGroup argument
				const error = yield* prepareFail(
					"SELECT $__timeGroup(1 OR 1=1) AS bucket FROM Logs WHERE $__orgFilter",
				)
				assert.strictEqual(error.code, "InvalidMacro")
			}
			{
				// escapes the org literal before validation
				const result = yield* prepareRawSql({
					...baseInput,
					orgId: OrgId.make("org'); DROP TABLE Logs --"),
					sql: "SELECT 1 FROM Logs WHERE $__orgFilter",
				})
				assert.include(result.sql, "OrgId = 'org\\')\\x3B DROP TABLE Logs --'")
			}
		}),
	)
})

const executeRows = (rows: ReadonlyArray<Record<string, unknown>>) =>
	makeExecuteRawSql({
		rawSqlQuery: () => Effect.succeed(rows),
	})(
		{},
		{
			...baseInput,
			sql: "SELECT 1 AS value WHERE $__orgFilter",
			context: "test",
		},
	)

// Regression: the row cap nests the query, so a terminal clause left in place
// lands mid-statement and ClickHouse fails with "Syntax error at 'FORMAT'".
it.effect("strips a trailing FORMAT clause instead of nesting it", () =>
	Effect.gen(function* () {
		for (const suffix of ["FORMAT JSONEachRow", "FORMAT JSON", "format CSV", "FORMAT JSONEachRow;"]) {
			const prepared = yield* prepareOk(`SELECT count() FROM Logs WHERE $__orgFilter\n${suffix}`)
			assert.notMatch(prepared.sql, /FORMAT/i, suffix)
			assert.match(prepared.sql, /LIMIT 1001$/)
		}
		{
			// keeps a FORMAT that is only a column reference
			const prepared = yield* prepareOk("SELECT format FROM Logs WHERE $__orgFilter")
			assert.include(prepared.sql, "SELECT format FROM Logs")
		}
		{
			// rejects an author-supplied SETTINGS clause
			const error = yield* prepareFail(
				"SELECT count() FROM Logs WHERE $__orgFilter SETTINGS max_execution_time=3000",
			)
			assert.strictEqual(error.code, "DisallowedStatement")
			assert.include(error.message, "SETTINGS is managed by Maple")
		}
		{
			// rejects INTO OUTFILE
			const error = yield* prepareFail(
				"SELECT count() FROM Logs WHERE $__orgFilter INTO OUTFILE '/tmp/x'",
			)
			assert.strictEqual(error.code, "DisallowedStatement")
			assert.include(error.message, "INTO OUTFILE")
		}
		{
			// accepts a single trailing terminator
			const prepared = yield* prepareOk("SELECT count() FROM Logs WHERE $__orgFilter;")
			assert.notInclude(prepared.sql, ";")
		}

		// `escapeClickHouseString` escapes quotes and backslashes, not `$` — with a
		// string replacement `$'` would splice the rest of the statement into the
		// literal, quotes and all.
		{
			// does not expand replacement patterns in interpolated values
			const prepared = yield* prepareRawSql({
				...baseInput,
				orgId: OrgId.make("org_$'_$&"),
				sql: "SELECT count() FROM Logs WHERE $__orgFilter AND Body = 'tail'",
			})
			assert.include(prepared.sql, "OrgId = 'org_$\\'_$&'")
		}
		{
			// expands $__orgFilter to a parenthesised predicate, alias-qualified when given one
			const prepared = yield* prepareOk(
				"SELECT 1 FROM traces t JOIN logs l ON t.TraceId = l.TraceId AND $__orgFilter(l) WHERE $__orgFilter(t) AND $__orgFilter",
			)
			assert.include(
				prepared.sql,
				"AND (l.OrgId = 'org_abc') WHERE (t.OrgId = 'org_abc') AND (OrgId = 'org_abc')",
			)
		}
	}),
)

it.effect("rejects an org filter a sibling OR escapes", () =>
	Effect.gen(function* () {
		{
			const error = yield* prepareFail(
				"SELECT 1 FROM traces WHERE $__orgFilter AND SpanName = 'Database.execute' OR (ServiceName = 'maple-api')",
			)
			assert.strictEqual(error.code, "InvalidMacro")
		}
		{
			// wraps $__timeFilter expansion in outer parentheses
			const prepared = yield* prepareOk(
				"SELECT 1 FROM traces WHERE $__orgFilter AND ($__timeFilter(Timestamp) OR $__timeFilter(EndTime))",
			)
			assert.include(
				prepared.sql,
				"((Timestamp >= toDateTime('2026-05-14 00:00:00') AND Timestamp <= toDateTime('2026-05-14 06:00:00')) OR (EndTime >= toDateTime('2026-05-14 00:00:00') AND EndTime <= toDateTime('2026-05-14 06:00:00')))",
			)
		}
		{
			// only expands raw SQL macros in unmasked spans (leaving literals and comments untouched)
			const prepared = yield* prepareOk(
				"SELECT '$__orgFilter' AS a, '$__startTime' AS b, '$__endTime' AS c, '$__timeFilter(Timestamp)' AS d, '$__timeGroup(Timestamp)' AS e FROM logs /* $__startTime */ WHERE $__orgFilter AND $__timeFilter(Timestamp) -- $__endTime",
			)
			assert.include(prepared.sql, "'$__orgFilter'")
			assert.include(prepared.sql, "'$__startTime'")
			assert.include(prepared.sql, "'$__endTime'")
			assert.include(prepared.sql, "'$__timeFilter(Timestamp)'")
			assert.include(prepared.sql, "'$__timeGroup(Timestamp)'")
			assert.include(prepared.sql, "/* $__startTime */")
			assert.include(prepared.sql, "-- $__endTime")
			assert.include(
				prepared.sql,
				"WHERE (OrgId = 'org_abc') AND (Timestamp >= toDateTime('2026-05-14 00:00:00') AND Timestamp <= toDateTime('2026-05-14 06:00:00') AND ",
			)
		}
		{
			// fails fast with ResourceLimit on 25 chained doubling CTEs
			const ctes = ["c0 AS (SELECT 1 AS x FROM traces WHERE $__orgFilter)"]
			for (let i = 1; i <= 25; i++) {
				ctes.push(`c${i} AS (SELECT a.x FROM c${i - 1} a JOIN c${i - 1} b ON a.x = b.x)`)
			}
			const sql = `WITH ${Arr.join(ctes, ",\n")} SELECT * FROM c25`
			const error = yield* prepareFail(sql)
			assert.strictEqual(error.code, "ResourceLimit")
			assert.include(error.message, "Expanded raw SQL exceeds")
		}
	}),
)

it.effect("makeExecuteRawSql", () =>
	Effect.gen(function* () {
		{
			// accepts exactly 1,000 rows and returns metadata
			const rows = Array.from({ length: MAX_RAW_SQL_RESULT_ROWS }, (_, value) => ({ value }))
			const result = yield* executeRows(rows)
			assert.strictEqual(result.rowCount, MAX_RAW_SQL_RESULT_ROWS)
			assert.deepStrictEqual(result.columns, ["value"])
		}
		{
			// rejects the 1,001-row sentinel
			const rows = Array.from({ length: MAX_RAW_SQL_RESULT_ROWS + 1 }, (_, value) => ({ value }))
			const error = yield* Effect.flip(executeRows(rows))
			assert.strictEqual(error.code, "ResourceLimit")
			assert.include(error.message, "rows")
		}
		{
			// rejects oversized cells, encoded output, and unserializable values
			const cellError = yield* Effect.flip(
				executeRows([{ value: Str.repeat(MAX_RAW_SQL_CELL_LENGTH + 1)("x") }]),
			)
			assert.strictEqual(cellError._tag, "@maple/http/errors/RawSqlValidationError")
			assert.strictEqual(cellError.code, "ResourceLimit")
			assert.include(cellError.message, "cells")

			const bytesError = yield* Effect.flip(
				executeRows(
					Array.from({ length: 100 }, (_, value) => ({
						value,
						payload: Str.repeat(Math.ceil(MAX_RAW_SQL_RESULT_BYTES / 100))("x"),
					})),
				),
			)
			assert.strictEqual(bytesError._tag, "@maple/http/errors/RawSqlValidationError")
			assert.strictEqual(bytesError.code, "ResourceLimit")
			assert.include(bytesError.message, "bytes")

			const jsonError = yield* Effect.flip(executeRows([{ value: 1n }]))
			assert.strictEqual(jsonError._tag, "@maple/http/errors/RawSqlValidationError")
			assert.strictEqual(jsonError.code, "ResourceLimit")
			assert.include(jsonError.message, "JSON serializable")
		}
	}),
)

describe("$__timeFilter(Timestamp) on logs", () => {
	const plain =
		"(Timestamp >= toDateTime('2026-05-14 00:00:00') AND Timestamp <= toDateTime('2026-05-14 06:00:00'))"
	const pruned =
		"(Timestamp >= toDateTime('2026-05-14 00:00:00') AND Timestamp <= toDateTime('2026-05-14 06:00:00')" +
		" AND TimestampTime >= toDateTime('2026-05-14 00:00:00') AND TimestampTime <= toDateTime('2026-05-14 06:00:00')" +
		" AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(toDateTime('2026-05-14 00:00:00'))" +
		" AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes(toDateTime('2026-05-14 06:00:00')))"
	const filter = "$__orgFilter AND $__timeFilter(Timestamp)"

	it.effect.each([
		`SELECT count() AS value FROM logs WHERE ${filter}`,
		`SELECT Timestamp, Body FROM logs PREWHERE ${filter} WHERE Body != 'x' ORDER BY Timestamp`,
		`SELECT toStartOfHour(Timestamp) AS t, count() FROM logs WHERE ${filter} GROUP BY t`,
		`SELECT max(n) FROM (SELECT count() AS n FROM logs WHERE ${filter} GROUP BY ServiceName)`,
		`WITH l AS (SELECT Body FROM logs WHERE ${filter}) SELECT count() FROM l`,
		`SELECT count() FROM logs WHERE $__orgFilter AND (Body = '' OR $__timeFilter(Timestamp))`,
		`Select count() From logs Where ${filter}`,
		`SELECT count() FROM logs WHERE $__orgFilter AND NOT ((Body = 'x') OR ($__timeFilter(Timestamp)))`,
		`SELECT count() FROM logs WHERE ${filter} AND arrayExists((k, v) -> v = '', mapKeys(LogAttributes), mapValues(LogAttributes))`,
	])("adds partition and bucket bounds: %s", (sql) =>
		Effect.gen(function* () {
			assert.include((yield* prepareOk(sql)).sql, pruned)
		}),
	)

	it.effect("drops the bounds when inlined copies of them would pass the size limit", () =>
		Effect.gen(function* () {
			const chained = (depth: number) => {
				const ctes = Arr.makeBy(
					depth,
					(i) => `c${i + 1} AS (SELECT a.x FROM c${i} a JOIN c${i} b ON a.x = b.x)`,
				)
				return `WITH c0 AS (SELECT Body AS x FROM logs WHERE ${filter}), ${Arr.join(ctes, ", ")} SELECT * FROM c${depth}`
			}
			assert.include((yield* prepareOk(chained(4))).sql, pruned)
			const { sql } = yield* prepareOk(chained(8))
			assert.include(sql, plain)
			assert.notInclude(sql, "TimestampTime")
			assert.strictEqual((yield* prepareFail(chained(9))).code, "ResourceLimit")
		}),
	)

	it.effect("keeps an alert window half-open", () =>
		Effect.gen(function* () {
			const { sql } = yield* prepareRawSql({
				...baseInput,
				sql: `SELECT count() AS value FROM logs WHERE ${filter}`,
				workload: "alert",
				wholeRange: true,
			})
			assert.include(sql, "Timestamp < toDateTime('2026-05-14 06:00:00') AND TimestampTime >=")
		}),
	)

	it.effect.each([
		// another table
		`SELECT count() FROM traces WHERE ${filter}`,
		`SELECT count() FROM traces WHERE ${filter} AND TraceId IN (SELECT TraceId FROM logs WHERE $__orgFilter)`,
		// more than one source, or an alias
		`SELECT count() FROM logs JOIN traces USING (TraceId) WHERE ${filter}`,
		`SELECT count() FROM logs l WHERE ${filter}`,
		// `Timestamp` or `logs` may name something else
		`WITH logs AS (SELECT * FROM traces WHERE $__orgFilter) SELECT count() FROM logs WHERE ${filter}`,
		`SELECT ObservedTimestamp AS Timestamp FROM logs WHERE ${filter}`,
		`SELECT ObservedTimestamp AS "Timestamp" FROM logs WHERE ${filter}`,
		`SELECT toStartOfHour(ObservedTimestamp) Timestamp FROM logs WHERE ${filter}`,
		`SELECT Body AS TimestampTime FROM logs WHERE ${filter}`,
		`SELECT Body AS /* sent */ Timestamp FROM logs WHERE ${filter}`,
		`SELECT count() FROM logs WHERE $__orgFilter AND arrayExists(Timestamp /* item */ -> $__timeFilter(Timestamp), [now()])`,
		`SELECT count() FROM logs WHERE $__orgFilter AND arrayExists(Timestamp /* ${Str.repeat(300)("x")} */ -> $__timeFilter(Timestamp), [now()])`,
		`SELECT count() FROM logs WHERE $__orgFilter AND arrayExists((Timestamp, ${Arr.join(
			Arr.makeBy(40, (i) => `parameter${i}`),
			", ",
		)}) -> $__timeFilter(Timestamp), [now()])`,
		`SELECT count() FROM logs WHERE $__orgFilter AND arrayExists(lambda(tuple(Timestamp), $__timeFilter(Timestamp)), [now()])`,
		`WITH Timestamp -> $__timeFilter(Timestamp) AS inside SELECT count() FROM logs WHERE $__orgFilter AND inside(now())`,
		// a condition outside WHERE prunes nothing
		`SELECT countIf($__timeFilter(Timestamp)) FROM logs WHERE $__orgFilter`,
		`SELECT Timestamp FROM logs WHERE $__orgFilter GROUP BY Timestamp HAVING $__timeFilter(Timestamp)`,
		// a subquery that starts with FROM
		`SELECT count() FROM logs WHERE $__orgFilter AND TraceId IN (FROM traces SELECT TraceId WHERE ${filter})`,
		// the subquery starts far after its parenthesis
		`SELECT count() FROM logs WHERE $__orgFilter AND TraceId IN (${Str.repeat(100)(" ")}SELECT TraceId FROM traces WHERE ${filter})`,
		`SELECT count() FROM logs WHERE $__orgFilter AND TraceId IN (/* ${Str.repeat(100)("x")} */ SELECT TraceId FROM traces WHERE ${filter})`,
	])("leaves the filter alone: %s", (sql) =>
		Effect.gen(function* () {
			const prepared = yield* prepareOk(sql)
			assert.include(prepared.sql, plain)
			assert.notInclude(prepared.sql, "toStartOfFiveMinutes")
		}),
	)
})
