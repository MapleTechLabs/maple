import { DateTime, Schema, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import {
	dashboardTimeBoundIssue,
	rawAlertPerformanceHints,
	rawAlertSampleCountWarning,
	RawSqlText,
	rawSqlIssue,
} from "./raw-sql"

const ok = "SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"

describe("rawSqlIssue", () => {
	it("accepts a well-formed query", () => {
		expect.soft(rawSqlIssue(ok)).toBeNull()
		expect.soft(rawSqlIssue(ok, { workload: "alert" })).toBeNull()

		// requires $__orgFilter
		expect.soft(rawSqlIssue("SELECT 1 FROM logs")?.code).toBe("MissingOrgFilter")

		// Same masking bug the org filter had: a macro in a comment expands to nothing,
		// so the alert would rescan all of history on every evaluation.
		// rejects an alert whose $__timeFilter is not executable
		for (const sql of [
			"SELECT count() AS v FROM traces WHERE $__orgFilter -- $__timeFilter(Timestamp)",
			"SELECT count() AS v FROM traces WHERE $__orgFilter /* $__timeFilter(Timestamp) */",
			"SELECT count() AS v, '$__timeFilter(Timestamp)' AS x FROM traces WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql, { workload: "alert" })?.code, sql).toBe("InvalidMacro")
		}

		// requires $__timeFilter for alerts only
		const sql = "SELECT count() FROM logs WHERE $__orgFilter"
		expect.soft(rawSqlIssue(sql)).toBeNull()
		expect.soft(rawSqlIssue(sql, { workload: "alert" })?.code).toBe("InvalidMacro")

		// accepts a time-bounded dashboard widget
		for (const sql of [
			"SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			"SELECT count() FROM logs WHERE $__orgFilter AND Timestamp >= $__startTime",
			"SELECT count() FROM logs WHERE $__orgFilter AND Timestamp BETWEEN $__startTime AND $__endTime",
		]) {
			expect.soft(rawSqlIssue(sql, { workload: "dashboard" }), sql).toBeNull()
		}

		// rejects a dashboard widget that reads outside the range
		for (const sql of [
			"SELECT count() FROM logs WHERE $__orgFilter",
			"SELECT count() FROM logs WHERE $__orgFilter AND Timestamp <= $__endTime",
			"SELECT count() FROM logs WHERE $__orgFilter -- $__timeFilter(Timestamp)",
			"SELECT $__startTime AS since, count() FROM logs WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql, { workload: "dashboard" })?.code, sql).toBe("InvalidMacro")
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// rejects an empty or oversized query, and says which it is
		expect.soft(rawSqlIssue("")).toMatchObject({ code: "ResourceLimit", message: "The SQL is empty" })
		expect.soft(rawSqlIssue(`SELECT '${Str.repeat(32_768)("x")}' WHERE $__orgFilter`)).toMatchObject({
			code: "ResourceLimit",
			message: "The SQL is 32796 characters long, over the limit of 32768",
		})
	})

	it("rejects a non-identifier macro argument", () => {
		const issue = rawSqlIssue("SELECT 1 WHERE $__orgFilter AND $__timeFilter(toDate(t))")
		expect.soft(issue?.code).toBe("InvalidMacro")
		expect.soft(issue?.message).toContain("column identifier")

		// rejects an unknown macro
		expect.soft(rawSqlIssue("SELECT $__nope WHERE $__orgFilter")?.code).toBe("UnresolvedMacro")

		// rejects multiple statements but tolerates one trailing terminator
		expect.soft(rawSqlIssue("SELECT 1 WHERE $__orgFilter; SELECT 2")?.code).toBe("MultipleStatements")
		expect.soft(rawSqlIssue("SELECT 1 WHERE $__orgFilter;")).toBeNull()

		// ignores semicolons inside strings and comments
		expect.soft(rawSqlIssue("SELECT ';' WHERE $__orgFilter -- ; here")).toBeNull()

		// rejects deny-listed statement keywords
		for (const keyword of ["INSERT", "DROP", "ALTER", "SYSTEM", "KILL"]) {
			expect
				.soft(rawSqlIssue(`${keyword} something WHERE $__orgFilter`)?.code)
				.toBe("DisallowedStatement")
		}

		// `$__orgFilter` used to be checked with a raw `includes`, so a mention in a
		// comment satisfied the requirement while expanding to nothing — the tenant
		// predicate became opt-out for anyone who noticed.
		// rejects $__orgFilter hidden from the query
		for (const sql of [
			"SELECT 1 FROM traces WHERE 1=1 -- $__orgFilter",
			"SELECT 1 FROM traces /* $__orgFilter */ WHERE 1=1",
			"SELECT '$__orgFilter' AS x FROM traces",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("MissingOrgFilter")
		}

		// Statement-shape checks say nothing about where a SELECT reads from, and a
		// table function makes the *server* fetch — per-org credentials never see it.
		// rejects network and filesystem table functions
		for (const sql of [
			"SELECT * FROM url('http://169.254.169.254/', JSONEachRow) WHERE $__orgFilter",
			"SELECT * FROM remote('10.0.0.1:9000', default.traces) WHERE $__orgFilter",
			"SELECT * FROM s3('https://x/y.parquet') WHERE $__orgFilter",
			"SELECT * FROM mysql('h:3306','d','t','u','p') WHERE $__orgFilter",
			"SELECT * FROM postgresql('h:5432','d','t','u','p') WHERE $__orgFilter",
			"SELECT * FROM file('/etc/passwd', LineAsString) WHERE $__orgFilter",
			// A subquery is the documented way past the org-filter requirement: the
			// outer query supplies OrgId while the inner one does the fetching.
			"SELECT OrgId FROM traces WHERE $__orgFilter AND SpanId IN (SELECT * FROM url('http://internal/'))",
			// Case and whitespace are not a bypass.
			"SELECT * FROM URL ('http://internal/') WHERE $__orgFilter",
			// Suffixed variants: an exact-name list matched `iceberg` but not
			// `icebergS3`, so every lake-format reader walked straight through.
			"SELECT * FROM icebergS3('https://x/y', 'k', 's') WHERE $__orgFilter",
			"SELECT * FROM icebergAzure('https://x/y') WHERE $__orgFilter",
			"SELECT * FROM deltaLakeS3('https://x/y') WHERE $__orgFilter",
			"SELECT * FROM deltaLakeAzure('https://x/y') WHERE $__orgFilter",
			"SELECT * FROM icebergS3Cluster('c', 'https://x/y') WHERE $__orgFilter",
			"SELECT * FROM s3Cluster('c', 'https://x/y.parquet') WHERE $__orgFilter",
			"SELECT * FROM executablePool('script', TSV, 'x UInt32') WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	// The check is anchored on the call form, so ordinary names survive.
	it("does not mistake a column or unrelated function for a table function", () => {
		for (const sql of [
			"SELECT urlHash(Url) AS h FROM traces WHERE $__orgFilter",
			"SELECT file FROM traces WHERE $__orgFilter",
			"SELECT domain(Url) AS d FROM traces WHERE $__orgFilter",
			"SELECT 'url(' AS literal FROM traces WHERE $__orgFilter",
			// Scalar functions sharing a prefix with a blocked name. These are why
			// `url`, `file` and `hive` are matched exactly rather than as prefixes.
			"SELECT URLHash(Url) AS h FROM traces WHERE $__orgFilter",
			"SELECT URLPathHierarchy(Url) AS p FROM traces WHERE $__orgFilter",
			"SELECT filesystemAvailable() AS free FROM traces WHERE $__orgFilter",
			"SELECT hiveHash(SpanName) AS h FROM traces WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// rejects INTO OUTFILE
		expect
			.soft(rawSqlIssue("SELECT 1 WHERE $__orgFilter INTO OUTFILE '/tmp/x'")?.message)
			.toContain("INTO OUTFILE")

		// rejects a non-SELECT query
		expect.soft(rawSqlIssue("EXPLAIN SELECT 1 WHERE $__orgFilter")?.code).toBe("DisallowedStatement")

		// accepts a leading WITH
		expect.soft(rawSqlIssue("WITH x AS (SELECT 1) SELECT * FROM x WHERE $__orgFilter")).toBeNull()

		// rejects an author-supplied SETTINGS clause
		const issue = rawSqlIssue("SELECT 1 WHERE $__orgFilter SETTINGS max_execution_time=3000")
		expect.soft(issue?.code).toBe("DisallowedStatement")
		expect.soft(issue?.message).toContain("SETTINGS is managed by Maple")

		// accepts a trailing FORMAT — the driver owns the wire format
		expect.soft(rawSqlIssue("SELECT 1 WHERE $__orgFilter FORMAT JSONEachRow")).toBeNull()

		// does not mistake a column named format, or a quoted settings, for a clause
		expect.soft(rawSqlIssue("SELECT `settings`, format FROM t WHERE $__orgFilter")).toBeNull()
	})

	// A SETTINGS in a subquery applies to the whole query context, so it is refused at any depth.
	it("rejects a nested SETTINGS clause", () => {
		for (const sql of [
			"SELECT 1 FROM traces WHERE $__orgFilter AND SpanId IN (SELECT SpanId FROM traces SETTINGS max_execution_time=3000)",
			"SELECT * FROM (SELECT 1 FROM traces SETTINGS max_memory_usage=0) WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql)?.message, sql).toContain("SETTINGS is managed by Maple")
		}

		// rejects further table functions
		for (const sql of [
			"SELECT * FROM cosn('https://x/y.parquet') WHERE $__orgFilter",
			"SELECT * FROM oss('https://x/y.parquet') WHERE $__orgFilter",
			"SELECT * FROM paimonS3('https://x/y') WHERE $__orgFilter",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT query FROM merge('db', '^q'))",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT * FROM mergeTreeIndex('db', 't'))",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
		{
			// accepts a function call as the start of WITH FILL
			const sql =
				"SELECT toStartOfInterval(Timestamp, INTERVAL 60 SECOND) AS bucket, count() AS c FROM logs WHERE $__orgFilter GROUP BY bucket ORDER BY bucket WITH FILL FROM toStartOfInterval(now() - INTERVAL 1 HOUR, INTERVAL 60 SECOND) TO now() STEP INTERVAL 60 SECOND"
			expect.soft(rawSqlIssue(sql)).toBeNull()
		}
		{
			// still refuses a reader as the start of WITH FILL
			const sql =
				"SELECT 1 AS b FROM logs WHERE $__orgFilter ORDER BY b WITH FILL FROM url('http://x/') TO 10"
			expect.soft(rawSqlIssue(sql)?.code).toBe("DisallowedFunction")
		}

		// names an exact-match table function in its message
		expect
			.soft(rawSqlIssue("SELECT * FROM url('http://x/') WHERE $__orgFilter")?.message)
			.toContain("Table function 'url'")

		// The masker blanks quoted identifiers, so a quoted name was invisible to the function check.
		// rejects a quoted function name
		for (const sql of [
			"SELECT * FROM `url`('http://x/', JSONEachRow) WHERE $__orgFilter",
			"SELECT * FROM \"file\"('/etc/hosts', LineAsString) WHERE $__orgFilter",
			"SELECT * FROM default.`s3` /* c */ ('https://x/y') WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}

		// Syntax the masker does not lex, so it and the server would disagree on what is code.
		// rejects syntax the validator cannot see through
		for (const [sql, message] of [
			["SELECT 1 FROM traces WHERE $__orgFilter # trailing", "'#' comments"],
			["#!/x\nSELECT 1 FROM traces WHERE $__orgFilter", "'#' comments"],
			["SELECT $$it's$$ FROM traces WHERE $__orgFilter", "Heredoc strings"],
			["SELECT $q$x$q$ FROM traces WHERE $__orgFilter", "Heredoc strings"],
			["SELECT 1 FROM traces /* a /* b */ c */ WHERE $__orgFilter", "Nested /* */ comments"],
			// The closing half of the outer comment sits where the masker reads a string.
			[
				"SELECT 1 FROM traces WHERE $__orgFilter AND 1 /* /* */ '*/ OR 1 OR 'a' = 'a'",
				"Nested /* */ comments",
			],
			[
				"SELECT 1 FROM traces WHERE 1 /*/*/ 'x */ ' != '*/ -- ' AND $__orgFilter",
				"Nested /* */ comments",
			],
			["SELECT 1 FROM traces WHERE 1 // '\n-- ' AND $__orgFilter", "'//' comments"],
			["SELECT 1 FROM traces WHERE 1 //* '\n-- */ AND $__orgFilter", "'//' comments"],
			["SELECT 1 FROM traces WHERE $__orgFilter) AS a UNION ALL SELECT 2 FROM (SELECT 2", "Unbalanced"],
			["SELECT count( FROM traces WHERE $__orgFilter", "Unbalanced"],
			[
				"SELECT $1$ ' $1$ AS a, 2 AS b, $1$ ' $1$ AS c FROM traces WHERE $__orgFilter",
				"Heredoc strings",
			],
			[
				"SELECT \u2018'\u2019 AS a, 2 AS b, \u2018'\u2019 AS c FROM traces WHERE $__orgFilter",
				"plain ASCII",
			],
			[
				"SELECT ServiceName FROM traces WHERE \u2018x\u2019 != \u2018 AND $__orgFilter AND \u2019",
				"plain ASCII",
			],
			["SELECT \u201Ca'b\u201D FROM traces WHERE $__orgFilter", "plain ASCII"],
			["SELECT count() FROM numbers\u200B(3) WHERE $__orgFilter", "plain ASCII"],
			["SELECT count() FROM system\u2060.tables WHERE $__orgFilter", "plain ASCII"],
			["SELECT 1 FROM traces\u3000WHERE $__orgFilter", "plain ASCII"],
			["SELECT 1 FROM traces WHERE $__orgFilter \u0000 AND 1", "plain ASCII"],
		] as const) {
			const issue = rawSqlIssue(sql)
			expect.soft(issue?.code, sql).toBe("DisallowedStatement")
			expect.soft(issue?.message, sql).toContain(message)
		}
	})

	it("says where the character it cannot read is", () => {
		const issue = rawSqlIssue("SELECT 1\nFROM traces\nWHERE $__orgFilter AND\u200BDuration > 0")
		expect.soft(issue?.message).toContain("U+200B at line 3, column 23")

		// still accepts these characters in literals, comments and plain identifiers
		for (const sql of [
			"SELECT '#1' AS tag FROM traces WHERE $__orgFilter",
			"SELECT '$$' AS s, '$x$' AS t, '*/' AS u FROM traces WHERE $__orgFilter",
			'SELECT `file`, "url" FROM traces WHERE $__orgFilter -- # not code',
			"SELECT `Url` AS u, count(`Url`) AS c FROM traces WHERE $__orgFilter /* $$ */",
			"SELECT urlHash(Url) AS h FROM traces WHERE $__orgFilter AND Url IN ('a', \"b\")",
			"SELECT 'caf\u00E9 \u2018quoted\u2019 \u200B' AS s FROM traces WHERE $__orgFilter -- \u2192 note",
			"SELECT count() AS `gr\u00F6\u00DFe` FROM traces /* \u2265 0, see /docs */ WHERE $__orgFilter",
			"SELECT 1 /* one */ AS a, 2 /* two */ AS b, '/* not a comment' AS c FROM traces WHERE $__orgFilter",
			"SELECT 1 / 2 AS half, '//' AS s, ')' AS p FROM traces WHERE $__orgFilter -- see http://x/ (docs",
			"SELECT\f1 AS a,\v2 AS b FROM traces WHERE $__orgFilter",
			// A no-break space, as pasted from a chat or a document.
			"SELECT count()\u00A0AS c FROM\u00A0traces WHERE\u00A0$__orgFilter",
			"SELECT `a.b` AS x, \"c d\" AS y, 'C:\\\\dir' AS z FROM traces WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}
	})
})

describe("RawSqlText", () => {
	const decode = Schema.decodeUnknownSync(RawSqlText)

	it("accepts a valid query and surfaces the validator's own message", () => {
		expect.soft(decode(ok)).toBe(ok)

		expect(() => decode("SELECT 1")).toThrow(/\$__orgFilter/)
		expect(() => decode("SELECT 1 WHERE $__orgFilter SETTINGS max_threads=8")).toThrow(
			/SETTINGS is managed by Maple/,
		)
	})
})

describe("rawAlertSampleCountWarning", () => {
	const noSamples = "SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"
	const withSamples =
		"SELECT countIf(StatusCode = 'Error') / count() AS value, count() AS samples FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"

	it("warns when a minimum above 1 would count rows", () => {
		expect.soft(rawAlertSampleCountWarning(noSamples, 50)).toMatch(/counts returned rows/)

		// stays quiet when the query selects samples or the minimum is trivial
		expect.soft(rawAlertSampleCountWarning(withSamples, 50)).toBeNull()
		expect.soft(rawAlertSampleCountWarning(noSamples, 1)).toBeNull()
		expect.soft(rawAlertSampleCountWarning(noSamples, 0)).toBeNull()

		// accepts a quoted alias and rejects one the engine would not read
		const quoted = (alias: string) =>
			`SELECT count() AS value, count() AS ${alias} FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)`
		expect.soft(rawAlertSampleCountWarning(quoted("`samples`"), 10)).toBeNull()
		expect.soft(rawAlertSampleCountWarning(quoted('"samples"'), 10)).toBeNull()
		expect.soft(rawAlertSampleCountWarning(quoted("Samples"), 10)).not.toBeNull()
		expect.soft(rawAlertSampleCountWarning(quoted("samples_total"), 10)).not.toBeNull()
		expect.soft(rawAlertSampleCountWarning(`${noSamples} AND t.samples > 0`, 10)).not.toBeNull()

		// ignores samples mentioned only in a comment or string
		expect.soft(rawAlertSampleCountWarning(`${noSamples} -- samples`, 10)).not.toBeNull()
		expect
			.soft(rawAlertSampleCountWarning(Str.replace("count()", "countIf(x = 'samples')")(noSamples), 10))
			.not.toBeNull()
	})
})

it("rawSqlIssue org filter placement", () => {
	// rejects an org filter an OR can bypass
	for (const sql of [
		"SELECT 1 FROM traces WHERE $__orgFilter AND SpanName = 'a' OR (ServiceName = 'b')",
		"SELECT 1 FROM traces WHERE a = 1 OR b = 2 AND $__orgFilter",
		"SELECT 1 FROM traces WHERE ($__orgFilter AND a = 1) OR b = 2",
		"SELECT 1 FROM traces WHERE NOT $__orgFilter",
		"SELECT 1 FROM traces WHERE not($__orgFilter)",
		"SELECT 1 FROM traces WHERE $__orgFilter OR 1 = 1 GROUP BY 1",
		"SELECT 1 FROM traces WHERE $__orgFilter AND toStartOfHour(Timestamp) > x OR Environment = 'prod'",
		"SELECT 1 FROM traces WHERE $__orgFilter AND (x = 1) OR y = 2",
	]) {
		expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
	}

	// accepts an org filter that is a top-level AND condition
	for (const sql of [
		"SELECT a OR b FROM traces WHERE $__orgFilter AND (x = 1 OR y = 2) GROUP BY 1",
		"SELECT 1 FROM traces WHERE ($__orgFilter) AND x = 1",
		"SELECT 1 FROM traces WHERE $__orgFilter AND (x IN (SELECT x FROM logs WHERE $__orgFilter) OR y = 1)",
		"SELECT 1 FROM traces t JOIN logs l ON t.TraceId = l.TraceId AND $__orgFilter(l) WHERE $__orgFilter(t) AND (a OR b)",
		"SELECT 1 FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) HAVING count() > 1 OR 1 = 1",
	]) {
		expect.soft(rawSqlIssue(sql), sql).toBeNull()
	}

	// rejects an alias that is not a table read in FROM/JOIN
	for (const sql of [
		"SELECT * FROM traces t CROSS JOIN (SELECT 'org_abc' AS OrgId) f WHERE $__orgFilter(f)",
		"WITH f AS (SELECT 'org_abc' AS OrgId) SELECT * FROM traces t, f WHERE $__orgFilter(f)",
		"WITH f AS (SELECT 'org_abc' AS OrgId) SELECT * FROM traces t JOIN f ON 1 = 1 WHERE $__orgFilter(f)",
		"SELECT * FROM traces t JOIN numbers(1) n ON 1 = 1 WHERE $__orgFilter(n)",
		"SELECT * FROM traces t WHERE $__orgFilter(x)",
		// An unaliased first table must not let a joined subquery's alias bind.
		"SELECT * FROM traces JOIN (SELECT 'org_abc' AS OrgId) f ON 1 = 1 WHERE $__orgFilter(f)",
		"SELECT * FROM traces CROSS JOIN (SELECT 'org_abc' AS OrgId) f WHERE $__orgFilter(f)",
	]) {
		expect.soft(rawSqlIssue(sql)?.message, sql).toContain("must name a table read in FROM or JOIN")
	}

	// accepts an alias bound to a table
	for (const sql of [
		"SELECT 1 FROM traces AS t WHERE $__orgFilter(t)",
		"SELECT 1 FROM traces WHERE $__orgFilter(traces)",
		"SELECT 1 FROM maple.traces t FINAL WHERE $__orgFilter(t)",
		"SELECT 1 FROM traces t LEFT JOIN logs AS l ON t.TraceId = l.TraceId WHERE $__orgFilter(t) AND $__orgFilter(l)",
		"SELECT 1 FROM traces JOIN logs l ON traces.TraceId = l.TraceId WHERE $__orgFilter(traces) AND $__orgFilter(l)",
		"SELECT 1 FROM traces FINAL JOIN logs l ON traces.TraceId = l.TraceId WHERE $__orgFilter(traces) AND $__orgFilter(l)",
	]) {
		expect.soft(rawSqlIssue(sql), sql).toBeNull()
	}

	// rejects a non-identifier alias
	expect.soft(rawSqlIssue("SELECT 1 FROM traces WHERE $__orgFilter(t OR 1)")?.code).toBe("InvalidMacro")

	// points system-table reads at the catalog
	expect
		.soft(rawSqlIssue("SELECT name FROM system.columns WHERE $__orgFilter")?.message)
		.toContain("describe_warehouse_tables")

	// refuses the warehouse's own service tables
	for (const sql of [
		"SELECT 1 FROM tinybird.pipe_stats_rt WHERE $__orgFilter",
		"SELECT 1 FROM `tinybird`.datasources_ops_log WHERE $__orgFilter",
		"SELECT 1 FROM traces WHERE $__orgFilter AND TraceId IN (SELECT trace_id FROM organization.pipe_stats)",
		"SELECT 1 FROM TINYBIRD . pipe_stats WHERE $__orgFilter",
	]) {
		expect.soft(rawSqlIssue(sql)?.code, sql).toBe("DisallowedStatement")
	}

	// leaves a column or a string with the same name alone
	for (const sql of [
		"SELECT organization FROM traces WHERE $__orgFilter",
		"SELECT 1 FROM traces WHERE $__orgFilter AND SpanName = 'tinybird.pipe_stats'",
	]) {
		expect.soft(rawSqlIssue(sql), sql).toBeNull()
	}
})

describe("rawSqlIssue org filter review follow-ups", () => {
	it("rejects an org filter wrapped in a function call", () => {
		for (const sql of [
			"SELECT 1 FROM traces WHERE coalesce($__orgFilter, 0) OR SpanName = 'x'",
			"SELECT 1 FROM traces WHERE if(SpanName = 'x', $__orgFilter, 1)",
			"SELECT 1 FROM traces WHERE multiIf(a = 1, $__orgFilter, 1)",
			"SELECT 1 FROM traces WHERE toUInt8($__orgFilter) AND x = 1",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		}

		// still accepts an org filter scoped to an IN subquery
		expect
			.soft(
				rawSqlIssue(
					"SELECT 1 FROM traces WHERE $__orgFilter AND x IN (SELECT x FROM logs WHERE $__orgFilter)",
				),
			)
			.toBeNull()

		// binds aliases from a comma-separated FROM list
		for (const sql of [
			"SELECT 1 FROM traces t, logs l WHERE $__orgFilter(t) AND $__orgFilter(l)",
			"SELECT 1 FROM traces AS t, default.logs AS l, metrics_sum m WHERE $__orgFilter(t) AND $__orgFilter(l) AND $__orgFilter(m)",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// still rejects a comma item that is not a table
		for (const sql of [
			"SELECT 1 FROM traces t, (SELECT 1 AS OrgId) l WHERE $__orgFilter(t) AND $__orgFilter(l)",
			"SELECT 1 FROM traces t, numbers(10) l WHERE $__orgFilter(t) AND $__orgFilter(l)",
			"WITH c AS (SELECT 1 AS OrgId) SELECT 1 FROM traces t, c l WHERE $__orgFilter(t) AND $__orgFilter(l)",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		}

		// rejects compound queries where any top-level set branch lacks $__orgFilter
		for (const sql of [
			"SELECT count() FROM traces WHERE $__orgFilter UNION ALL SELECT count() FROM logs",
			"SELECT count() FROM traces UNION SELECT count() FROM logs WHERE $__orgFilter",
			"SELECT TraceId FROM traces WHERE $__orgFilter INTERSECT SELECT TraceId FROM logs",
			"SELECT TraceId FROM traces WHERE $__orgFilter EXCEPT DISTINCT SELECT TraceId FROM logs",
			"(SELECT count() FROM traces WHERE $__orgFilter) UNION ALL (SELECT count() FROM logs)",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("MissingOrgFilter")
		}

		// rejects compound alert and dashboard queries where a branch lacks a time bound
		for (const sql of [
			"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) UNION ALL SELECT count() FROM logs WHERE $__orgFilter",
			"SELECT TraceId FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) INTERSECT SELECT TraceId FROM logs WHERE $__orgFilter",
			"SELECT TraceId FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) EXCEPT SELECT TraceId FROM logs WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql, { workload: "alert" })?.code, sql).toBe("InvalidMacro")
			expect.soft(rawSqlIssue(sql, { workload: "dashboard" })?.code, sql).toBe("InvalidMacro")
			expect.soft(rawSqlIssue(sql, { workload: "interactive" }), sql).toBeNull()
		}
	})

	it("asks no filter of a UNION branch that selects only constants", () => {
		const scoped =
			"SELECT ServiceName AS env, 1 AS hit FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"
		for (const workload of ["alert", "dashboard", "interactive"] as const) {
			for (const sql of [
				`SELECT env AS \`group\`, toFloat64(sum(hit)) AS value FROM (${scoped} UNION ALL SELECT arrayJoin(['a', 'b']) AS env, 0 AS hit) GROUP BY env`,
				`${scoped} UNION ALL SELECT 'x', 0`,
				`${scoped} UNION ALL (SELECT 'x', 0)`,
				`SELECT 'x' AS env, 0 AS hit UNION ALL ${scoped}`,
				`${scoped} UNION ALL SELECT toString($__startTime), -1.5`,
				`${scoped} UNION ALL SELECT 'x', $__interval_s`,
				`${scoped} UNION ALL SELECT $environment, 0`,
				`${scoped} UNION ALL SELECT \${environment}, 1e3 + 1.5e-3 + 0xFF`,
				`${scoped} UNION ALL SELECT 'x', 0 FORMAT JSONEachRow;`,
				`${scoped} UNION ALL SELECT 'x', CAST(0 AS Nullable(Float64))`,
				`${scoped} UNION ALL SELECT 'x', NOT (false)`,
			]) {
				expect.soft(rawSqlIssue(sql, { workload }), `${workload}: ${sql}`).toBeNull()
			}
			for (const branch of [
				"SELECT 'x', count() FROM logs",
				"SELECT 'x', 1FROM logs",
				"SELECT 'x', (SELECT count() FROM logs)",
				"WITH (SELECT count() FROM logs) AS n SELECT 'x', n",
				"WITH c AS (SELECT count() AS n FROM logs) SELECT 'x', n FROM c",
				"SELECT 'x', 1 IN logs",
				"SELECT 'x', in('a', logs)",
				"SELECT 'x' AS a, 1 AS in(logs)",
				"SELECT 'x', 1 ORDER BY 1 WITH FILL FROM logs",
				"SELECT 'x', number FROM numbers(3)",
				"SELECT OrgId, 1",
				"SELECT string, 1",
				"SELECT 1abc, 1",
				"SELECT 'x', 1e3FROM logs",
				"SELECT 'x', {environment}",
				"SELECT 'x', ${environment} FROM logs",
				"SELECT 'x', ${in}('a', logs)",
				"SELECT 1 FORMAT FROM logs",
				"SELECT 1 AS format FROM logs",
				"SELECT 'x', NOT (SELECT count() FROM logs)",
				"SELECT 'x', $environment IN logs",
				"SELECT 'x', $in('a', logs)",
				"SELECT 'x', $x FROM logs",
				"SELECT 'x', 1 AS as FROM logs",
				"SELECT CAST(1 AS FROM logs)",
				"SELECT 'x', tuple(1)FROM logs",
				"SELECT 'x', 1 AS `a` FROM `logs`",
			]) {
				const sql = `${scoped} UNION ALL ${branch}`
				expect
					.soft(rawSqlIssue(sql, { workload })?.code, `${workload}: ${sql}`)
					.toBe("MissingOrgFilter")
			}
			expect
				.soft(rawSqlIssue("SELECT 1 UNION ALL SELECT 2", { workload })?.code)
				.toBe("MissingOrgFilter")
		}
	})

	it("accepts compound queries when every branch carries $__orgFilter and required time bounds", () => {
		const sql =
			"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) UNION ALL SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"
		expect(rawSqlIssue(sql, { workload: "interactive" })).toBeNull()
		expect(rawSqlIssue(sql, { workload: "dashboard" })).toBeNull()
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT ServiceName, count() FROM base WHERE ServiceName = 'a' UNION ALL SELECT ServiceName, count() FROM base WHERE ServiceName = 'b'",
				{ workload: "alert" },
			),
		).toBeNull()
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT ServiceName, count() FROM base WHERE ServiceName = 'a' UNION ALL SELECT ServiceName, count() FROM base WHERE ServiceName = 'b'",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT ServiceName FROM base UNION ALL SELECT ServiceName FROM logs",
			)?.code,
		).toBe("MissingOrgFilter")
		expect(
			rawSqlIssue(
				"SELECT * EXCEPT (DurationQuantiles) FROM service_operations_hourly WHERE $__orgFilter",
			),
		).toBeNull()
		// Column aliases named union/intersect must not be split as compound queries.
		expect(rawSqlIssue("SELECT count() AS union FROM logs WHERE $__orgFilter")).toBeNull()
		expect(rawSqlIssue("SELECT count() AS intersect FROM logs WHERE $__orgFilter")).toBeNull()
		// Quoted CTE reads and trailing semicolons inherit the CTE's org/time filters.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter) SELECT count() FROM `base`;",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				'WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter) SELECT count() FROM "base" UNION ALL SELECT count() FROM base;',
			),
		).toBeNull()
		// ClickHouse scalar WITH entries keep preceding CTEs validated.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT ServiceName FROM logs WHERE $__orgFilter), 1 AS n SELECT count() + n FROM base UNION ALL SELECT count() FROM base",
			),
		).toBeNull()
		// Quoted literals after a column/alias inside macros must be rejected.
		expect(
			rawSqlIssue("SELECT $__timeGroup(Timestamp 'ignored') FROM logs WHERE $__orgFilter")?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue("SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp 'ignored')")
				?.code,
		).toBe("InvalidMacro")
		expect(rawSqlIssue("SELECT count() FROM traces t WHERE $__orgFilter(t 'ignored')")?.code).toBe(
			"InvalidMacro",
		)
		// Form feed / vertical tab separators and quoted CTE declarations.
		expect(
			rawSqlIssue(
				"WITH\v base AS (SELECT ServiceName FROM logs WHERE $__orgFilter) SELECT ServiceName FROM base UNION ALL SELECT ServiceName FROM base",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				'WITH "base" AS (SELECT ServiceName FROM logs WHERE $__orgFilter) SELECT ServiceName FROM "base" UNION ALL SELECT ServiceName FROM "base"',
			),
		).toBeNull()
		// Expression FROM (EXTRACT) and ARRAY JOIN do not count as external table sources.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter) SELECT EXTRACT(DAY FROM Timestamp) FROM base",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT tags FROM logs WHERE $__orgFilter) SELECT tag FROM base ARRAY JOIN tags AS tag",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT tags FROM logs WHERE $__orgFilter) SELECT tag FROM base LEFT ARRAY JOIN tags AS tag",
			),
		).toBeNull()
		// Subquery inside EXTRACT still counts as a table read and cannot inherit CTE filters.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter) SELECT EXTRACT(DAY FROM (SELECT max(Timestamp) FROM traces)) FROM base",
			)?.code,
		).toBe("MissingOrgFilter")
		// ClickHouse FROM-first subqueries and parenthesized UNION branches cannot bypass CTE validation.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT (FROM traces SELECT max(Timestamp)) FROM base",
			)?.code,
		).toBe("MissingOrgFilter")
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT (FROM traces SELECT max(Timestamp)) FROM base",
			)?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue(
				"SELECT Timestamp FROM logs WHERE $__orgFilter UNION ALL (FROM traces SELECT Timestamp)",
			)?.code,
		).toBe("MissingOrgFilter")
		// WITH FILL FROM is an ORDER BY gap-fill expression, not a table source.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT toStartOfMinute(Timestamp) AS bucket FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT bucket FROM base ORDER BY bucket WITH FILL FROM toStartOfMinute($__startTime)",
			),
		).toBeNull()
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT toStartOfMinute(Timestamp) AS bucket FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT bucket FROM base ORDER BY bucket WITH FILL FROM toStartOfMinute($__startTime)",
			),
		).toBeNull()
		// Derived tables that read only validated CTEs are accepted for both org-filter and dashboard time-bound checks.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (SELECT Timestamp FROM base) AS s",
			),
		).toBeNull()
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (SELECT Timestamp FROM base) AS s",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (FROM base SELECT Timestamp) AS s",
			),
		).toBeNull()
		// Derived tables reading unbounded tables or followed by comma-separated unbounded tables are still rejected.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (SELECT Timestamp FROM base) AS s, traces",
			)?.code,
		).toBe("MissingOrgFilter")
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (SELECT Timestamp FROM base) AS s, traces",
			)?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM (SELECT Timestamp FROM base UNION ALL SELECT Timestamp FROM traces) AS s",
			)?.code,
		).toBe("MissingOrgFilter")
		// Unclassified FROM/comma items cannot hide a later unbounded table from CTE inheritance.
		expect(
			dashboardTimeBoundIssue(
				"WITH bounded_cte AS (SELECT 1 AS a FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT * FROM bounded_cte, (SELECT 1 AS x) AS s, traces",
			)?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue(
				"WITH bounded_cte AS (SELECT 1 AS a FROM logs WHERE $__orgFilter) SELECT * FROM bounded_cte, (SELECT 1 AS x) AS s, traces",
			)?.code,
		).toBe("MissingOrgFilter")
		// ClickHouse CTE names are case-sensitive: `WITH Traces AS (...)` does not shadow table `traces`.
		expect(
			rawSqlIssue("WITH Traces AS (SELECT TraceId FROM logs WHERE $__orgFilter) SELECT * FROM traces")
				?.code,
		).toBe("MissingOrgFilter")
		expect(
			dashboardTimeBoundIssue(
				"WITH Traces AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT * FROM traces",
			)?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue(
				"WITH Traces AS (SELECT Timestamp FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT * FROM Traces",
			),
		).toBeNull()
		// Unparenthesized `IN tableName` reads the named table and cannot bypass CTE validation.
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT TraceId FROM logs WHERE $__orgFilter) SELECT * FROM base WHERE TraceId IN traces",
			)?.code,
		).toBe("MissingOrgFilter")
		expect(
			dashboardTimeBoundIssue(
				"WITH base AS (SELECT TraceId FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT * FROM base WHERE TraceId IN traces",
			)?.code,
		).toBe("InvalidMacro")
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT TraceId FROM logs WHERE $__orgFilter) SELECT * FROM base WHERE (TraceId NOT IN traces)",
			)?.code,
		).toBe("MissingOrgFilter")
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT TraceId FROM logs WHERE $__orgFilter), ids AS (SELECT TraceId FROM traces WHERE $__orgFilter) SELECT * FROM base WHERE TraceId IN ids",
			),
		).toBeNull()
		expect(
			rawSqlIssue(
				"WITH base AS (SELECT TraceId, Body FROM logs WHERE $__orgFilter) SELECT position('err' IN Body) FROM base WHERE TraceId IN ('a', 'b')",
			),
		).toBeNull()
		// Deeply nested CTEs hit the cumulative validation budget instead of doing quadratic work.
		let nested = "SELECT 1 FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"
		for (let i = 0; i < 40; i++) {
			nested = `WITH c${i} AS (${nested}) SELECT * FROM c${i}`
		}
		expect(rawSqlIssue(nested)?.code).toBe("ResourceLimit")
		expect(dashboardTimeBoundIssue(nested)?.code).toBe("ResourceLimit")
	})
})

describe("rawSqlIssue security hardening", () => {
	it("treats no-break space as SQL whitespace in structural checks", () => {
		for (const sql of [
			"SELECT 1 FROM traces WHERE $__orgFilter UNION\u00A0SELECT 1 FROM logs",
			"SELECT 1 FROM traces WHERE $__orgFilter UNION\u00A0ALL\u00A0SELECT 1 FROM logs",
			"SELECT TraceId FROM traces WHERE $__orgFilter EXCEPT\u00A0(SELECT TraceId FROM logs)",
			"WITH c AS (SELECT TraceId FROM logs WHERE $__orgFilter) SELECT * FROM c WHERE TraceId IN\u00A0traces",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("MissingOrgFilter")
		}

		// accepts no-break space inside valid CTEs and still rejects U+3000
		expect
			.soft(
				rawSqlIssue(
					"WITH\u00A0c\u00A0AS\u00A0(SELECT 1 FROM logs WHERE $__orgFilter)\u00A0SELECT * FROM\u00A0c",
				),
			)
			.toBeNull()
		expect
			.soft(rawSqlIssue("SELECT 1 FROM traces\u3000WHERE $__orgFilter")?.code)
			.toBe("DisallowedStatement")

		// rejects semicolons inside quoted identifiers
		for (const sql of [
			"SELECT 1 AS `a;b` FROM traces WHERE $__orgFilter",
			'SELECT 1 AS "a;b" FROM traces WHERE $__orgFilter',
		]) {
			const issue = rawSqlIssue(sql)
			expect.soft(issue?.code, sql).toBe("DisallowedStatement")
			expect.soft(issue?.message, sql).toBe("`;` is not allowed inside quoted identifiers.")
		}

		// still accepts semicolons in strings, comments, and trailing terminator
		for (const sql of [
			"SELECT ';' AS semi FROM traces WHERE $__orgFilter",
			"SELECT 1 FROM traces WHERE $__orgFilter -- ; comment",
			"SELECT 1 FROM traces WHERE $__orgFilter /* ; comment */",
			"SELECT 1 FROM traces WHERE $__orgFilter;",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// enforces positive $__orgFilter placement
		for (const sql of [
			"SELECT 1 FROM traces WHERE Duration BETWEEN 1 AND $__orgFilter",
			"SELECT 1 FROM traces WHERE Duration BETWEEN 1 AND ($__orgFilter)",
			"SELECT 1 FROM traces WHERE $__orgFilter = 0",
			"SELECT 1 FROM traces WHERE $__orgFilter != 1",
			"SELECT 1 FROM traces WHERE 1 = $__orgFilter",
			"SELECT 1 FROM traces WHERE $__orgFilter + 1 > 0",
			"SELECT 1 FROM traces WHERE $__orgFilter ? 1 : 0",
			"SELECT 1 FROM traces WHERE $__orgFilter IS NOT NULL",
			"SELECT 1 FROM traces WHERE $__orgFilter IN (0, 1)",
			"SELECT 1 FROM traces WHERE $__orgFilter GLOBAL IN (0, 1)",
			"SELECT 1 FROM traces WHERE ($__orgFilter) = 0",
			"SELECT 1 FROM traces WHERE NOT ($__orgFilter)",
			"SELECT 1 FROM traces WHERE CASE WHEN $__orgFilter THEN 1 ELSE 0 END",
			"SELECT 1 FROM traces WHERE CASE WHEN a = 1 AND $__orgFilter AND b = 1 THEN 1 ELSE 0 END",
			"SELECT $__orgFilter FROM traces",
			"SELECT 1 FROM traces HAVING $__orgFilter",
			"SELECT 1 FROM traces QUALIFY $__orgFilter",
			"SELECT 1 FROM traces WHERE a = 1 HAVING b = 1 AND $__orgFilter",
			"SELECT 1 FROM traces WHERE a = 1 QUALIFY b = 1 AND $__orgFilter",
			"SELECT 1 FROM traces t JOIN logs l ON $__orgFilter(l) GLOBAL IN (0, 1)",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		}

		// accepts valid positive $__orgFilter placement
		for (const sql of [
			"SELECT 1 FROM traces WHERE Duration BETWEEN 1 AND 10 AND $__orgFilter",
			"SELECT 1 FROM traces PREWHERE $__orgFilter WHERE ServiceName = 'api'",
			"SELECT 1 FROM traces t JOIN logs l ON $__orgFilter(l) WHERE $__orgFilter(t)",
			"SELECT 1 FROM traces t JOIN logs l ON $__orgFilter(l) LEFT JOIN metrics_sum m ON $__orgFilter(m) WHERE $__orgFilter(t)",
			"SELECT 1 FROM traces WHERE CASE WHEN StatusCode = 'Error' THEN 1 ELSE 0 END = 1 AND $__orgFilter",
			"SELECT 1 FROM traces WHERE ($__orgFilter AND a = 1) AND b = 2",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// rejects an identifier or closing bracket immediately before a macro
		for (const sql of [
			"SELECT 1 FROM traces WHERE isNotNull$__orgFilter",
			"SELECT 1 FROM traces WHERE file$__orgFilter",
			"SELECT 1 FROM traces WHERE isNotNull $__orgFilter",
			"SELECT 1 FROM traces WHERE isNotNull/**/$__orgFilter",
			"SELECT 1 FROM traces WHERE `isNotNull`$__orgFilter",
			"SELECT 1 FROM traces WHERE `and` $__orgFilter",
			"SELECT 1 FROM traces WHERE $__orgFilter AND isNotNull $__timeFilter(Timestamp)",
			"SELECT 1 FROM traces WHERE (1)$__orgFilter",
			"SELECT 1 FROM traces WHERE arr[1]$__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		}
	})

	it("accepts macros preceded by allow-listed SQL keywords", () => {
		for (const sql of [
			"WITH $__interval_s AS step SELECT step FROM traces WHERE $__orgFilter",
			"SELECT toStartOfInterval(Timestamp, INTERVAL $__interval_s SECOND) AS b, count() FROM traces WHERE $__orgFilter GROUP BY b ORDER BY b WITH FILL FROM $__startTime TO $__endTime STEP $__interval_s",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// rejects explicit and implicit aliases named OrgId
		for (const sql of [
			"SELECT 'org_abc' AS OrgId FROM traces WHERE $__orgFilter",
			"SELECT 'org_abc' AS `OrgId` FROM traces WHERE $__orgFilter",
			"SELECT 'org_abc' AS \"orgid\" FROM traces WHERE $__orgFilter",
			"WITH 'org_abc' AS OrgId SELECT * FROM traces WHERE $__orgFilter",
			"SELECT 1 FROM traces ARRAY JOIN ['org_abc'] AS OrgId WHERE $__orgFilter",
			"SELECT 'org_abc' OrgId FROM traces WHERE $__orgFilter",
			"SELECT 1 OrgId FROM traces WHERE $__orgFilter",
			"SELECT 1. OrgId FROM traces WHERE $__orgFilter",
			"SELECT (1) OrgId FROM traces WHERE $__orgFilter",
			"SELECT ['org_abc'][1] OrgId FROM traces WHERE $__orgFilter",
			"SELECT ServiceName OrgId FROM traces WHERE $__orgFilter",
			"SELECT `ServiceName` OrgId FROM traces WHERE $__orgFilter",
			"SELECT 'org_abc' \"OrgId\" FROM traces WHERE $__orgFilter",
			"SELECT 1 + OrgId AS OrgId FROM traces WHERE $__orgFilter",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		}

		// accepts harmless OrgId projections and self-aliases
		for (const sql of [
			"SELECT OrgId AS OrgId FROM traces WHERE $__orgFilter",
			"SELECT t.OrgId AS OrgId FROM traces t WHERE $__orgFilter(t)",
			"SELECT ServiceName, t.OrgId AS OrgId FROM traces t WHERE $__orgFilter(t)",
			"SELECT OrgId, count() FROM traces WHERE $__orgFilter GROUP BY OrgId",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}

		// rejects queries whose $__orgFilter only scopes a subquery
		for (const sql of [
			"SELECT * FROM traces WHERE SpanId IN (SELECT SpanId FROM logs WHERE $__orgFilter)",
			"SELECT (SELECT count() FROM logs WHERE $__orgFilter) AS n, * FROM traces",
			"SELECT * FROM traces WHERE EXISTS (SELECT 1 FROM logs WHERE $__orgFilter)",
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter) AS x JOIN logs ON 1 = 1",
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter) AS x, logs",
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter UNION ALL SELECT Timestamp FROM logs) AS x",
			"SELECT count() FROM (SELECT TraceId FROM traces WHERE $__orgFilter) WHERE TraceId IN (SELECT TraceId FROM logs)",
		]) {
			expect.soft(rawSqlIssue(sql)?.code, sql).toBe("MissingOrgFilter")
		}

		// accepts derived subqueries that scope their own sources
		for (const sql of [
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter) AS x",
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter) AS x WHERE Timestamp > $__startTime",
			"SELECT * FROM (SELECT Timestamp FROM traces WHERE $__orgFilter) AS x JOIN (SELECT Timestamp FROM logs WHERE $__orgFilter) AS y ON x.Timestamp = y.Timestamp",
			"SELECT count() FROM (SELECT TraceId FROM traces WHERE $__orgFilter) WHERE TraceId IN (SELECT TraceId FROM trace_index WHERE $__orgFilter)",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT SpanId FROM logs)",
		]) {
			expect.soft(rawSqlIssue(sql), sql).toBeNull()
		}
	})
})

describe("rawAlertPerformanceHints", () => {
	const codes = (sql: string) => Arr.map(rawAlertPerformanceHints(sql), (hint) => [hint.code, hint.line])

	it("asks for a service filter on logs and traces, at the FROM line", () => {
		expect
			.soft(
				codes("SELECT count() AS value\nFROM logs\nWHERE $__orgFilter AND $__timeFilter(Timestamp)"),
			)
			.toEqual([["no_service_filter", 2]])
		expect
			.soft(codes("SELECT count() AS value FROM default.traces WHERE $__orgFilter"))
			.toEqual([["no_service_filter", 1]])

		// flags a Body match that starts with a wildcard
		const sql = Arr.join(
			[
				"SELECT count() AS value FROM logs",
				"WHERE $__orgFilter AND ServiceName = 'api'",
				"  AND Body ILIKE '%webhook%failed%'",
			],
			"\n",
		)
		expect.soft(codes(sql)).toEqual([["body_wildcard_match", 3]])

		// stays quiet on a query that already filters well
		expect
			.soft(
				codes(
					"SELECT count() AS value FROM logs WHERE $__orgFilter AND ServiceName = 'api' AND Body LIKE 'webhook failed%'",
				),
			)
			.toEqual([])
		expect.soft(codes("SELECT count() AS value FROM metrics_sum WHERE $__orgFilter")).toEqual([])

		// ignores table names and patterns inside strings and comments
		expect
			.soft(
				codes("SELECT 'FROM logs' AS value FROM metrics_gauge WHERE $__orgFilter -- Body ILIKE '%x'"),
			)
			.toEqual([])
	})
})

it("peelOuterParens nesting bound", () => {
	{
		// stays fast on deeply nested parentheses near MAX_RAW_SQL_LENGTH
		const depth = 6_000
		const deep = `${Str.repeat(depth)("(")}SELECT count() FROM traces WHERE $__orgFilter${Str.repeat(depth)(")")}`
		const startedAt = DateTime.nowUnsafe().epochMilliseconds
		const issue = rawSqlIssue(deep)
		const elapsedMs = DateTime.nowUnsafe().epochMilliseconds - startedAt
		expect.soft(elapsedMs).toBeLessThan(2_000)
		expect.soft(issue).not.toBeNull()
	}
	{
		// stays fast and accepts deeply parenthesized scalar projections
		const depth = 4_000
		const deepScalar = `SELECT ${Str.repeat(depth)("(")}1${Str.repeat(depth)(")")} FROM traces WHERE $__orgFilter`
		const startedAt = DateTime.nowUnsafe().epochMilliseconds
		const issue = rawSqlIssue(deepScalar)
		const elapsedMs = DateTime.nowUnsafe().epochMilliseconds - startedAt
		expect.soft(elapsedMs).toBeLessThan(2_000)
		expect.soft(issue).toBeNull()
	}

	// accepts standalone OFFSET, sibling CASE after grouped $__orgFilter, and source-free scalar subqueries over validated CTEs
	expect.soft(rawSqlIssue("SELECT Timestamp FROM traces WHERE $__orgFilter OFFSET 10")).toBeNull()
	expect
		.soft(
			rawSqlIssue(
				"SELECT Timestamp FROM traces WHERE ($__orgFilter AND CASE WHEN Duration > 0 THEN 1 ELSE 0 END = 1)",
			),
		)
		.toBeNull()
	expect
		.soft(
			rawSqlIssue("SELECT Timestamp FROM traces WHERE CASE WHEN $__orgFilter THEN 1 ELSE 0 END = 1")
				?.code,
		)
		.toBe("InvalidMacro")
	expect
		.soft(
			rawSqlIssue(
				"WITH c AS (SELECT Timestamp FROM traces WHERE $__orgFilter) SELECT Timestamp, (SELECT 1) AS marker FROM c",
			),
		)
		.toBeNull()
	expect.soft(rawSqlIssue("SELECT (SELECT 1)")?.code).toBe("MissingOrgFilter")
	expect
		.soft(
			rawSqlIssue(
				"WITH c AS (SELECT Timestamp FROM traces WHERE $__orgFilter) SELECT Timestamp, (SELECT count() FROM logs) AS n FROM c",
			)?.code,
		)
		.toBe("MissingOrgFilter")

	// rejects OR bypasses hidden behind dot-qualified keyword identifiers like t.offset or t.case/t.end
	expect
		.soft(
			rawSqlIssue(
				'SELECT * FROM (SELECT *, 1 AS "offset" FROM traces) AS t WHERE $__orgFilter AND t.offset = 1 OR 1 = 1',
			)?.code,
		)
		.toBe("InvalidMacro")
	expect
		.soft(
			rawSqlIssue(
				'SELECT * FROM (SELECT *, 1 AS "case", 1 AS "end" FROM traces) AS t WHERE $__orgFilter AND t.case = 1 OR t.end = 1',
			)?.code,
		)
		.toBe("InvalidMacro")
	expect
		.soft(rawSqlIssue("SELECT * FROM traces WHERE CASE 1. WHEN $__orgFilter THEN 1. END = 1")?.code)
		.toBe("InvalidMacro")

	{
		// stays fast on repeated $__orgFilter AND CASE clauses near MAX_RAW_SQL_LENGTH
		const clause = "$__orgFilter AND CASE WHEN 1 THEN 1 ELSE 0 END = 1"
		const repeated = `SELECT count() FROM traces WHERE ${Arr.join(Arr.replicate(clause, 500), " AND ")}`
		const startedAt = DateTime.nowUnsafe().epochMilliseconds
		const issue = rawSqlIssue(repeated)
		const elapsedMs = DateTime.nowUnsafe().epochMilliseconds - startedAt
		expect.soft(elapsedMs).toBeLessThan(2_000)
		expect.soft(issue).toBeNull()
	}

	// handles quoted 'as' before WITH FILL, dot-qualified t.between, and parenthesized scalar subqueries next to $__orgFilter
	expect
		.soft(
			rawSqlIssue(
				'SELECT Timestamp AS "as" FROM traces WHERE $__orgFilter ORDER BY "as" WITH FILL FROM toDateTime(0)',
			),
		)
		.toBeNull()
	expect
		.soft(
			rawSqlIssue(
				'SELECT * FROM (SELECT *, 1 AS "between" FROM traces WHERE $__orgFilter) AS t WHERE t.between = 1 AND $__orgFilter',
			),
		)
		.toBeNull()
	expect
		.soft(rawSqlIssue("SELECT Timestamp FROM traces WHERE ((SELECT 1) = 1 AND $__orgFilter)"))
		.toBeNull()

	// rejects derived set queries whose parenthesized first operand omits $__orgFilter
	expect
		.soft(
			rawSqlIssue(
				"SELECT * FROM ((SELECT Timestamp FROM traces) UNION ALL SELECT Timestamp FROM traces WHERE $__orgFilter) AS t",
			)?.code,
		)
		.toBe("MissingOrgFilter")
	expect
		.soft(
			rawSqlIssue(
				"SELECT * FROM (((SELECT Timestamp FROM traces) UNION ALL SELECT Timestamp FROM traces WHERE $__orgFilter)) AS t",
			)?.code,
		)
		.toBe("MissingOrgFilter")

	{
		// reports ResourceLimit when deeply nested grouped predicates exhaust org-filter work budget
		const depth = 600
		const inner = "$__orgFilter AND CASE WHEN 1 THEN 1 ELSE 0 END = 1"
		const nested = `SELECT Timestamp FROM traces WHERE ${Str.repeat(depth)("(")}${inner}${Str.repeat(depth)(")")}`
		expect.soft(rawSqlIssue(nested)?.code).toBe("ResourceLimit")
	}
})
