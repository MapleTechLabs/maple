import { describe, expect, it } from "vitest"
import { rawSqlIssue } from "./raw-sql"

describe("rawSqlIssue table sources", () => {
	it("rejects Unicode-quoted names", () => {
		for (const sql of [
			// ClickHouse lexes Unicode double quotes as a quoted identifier.
			"SELECT * FROM “file”('/x', LineAsString) WHERE $__orgFilter",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT * FROM “url”('http://x/'))",
			"SELECT “getMacro”('shard') AS v FROM traces WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql), sql).not.toBeNull()
		}
	})

	// The server decodes escapes in a quoted identifier by rules of its own, malformed ones included.
	it("rejects an escape inside a quoted identifier", () => {
		for (const sql of [
			"SELECT * FROM `\\x75rl`('http://x/') WHERE $__orgFilter",
			'SELECT * FROM "fi\\"le"(\'/x\') WHERE $__orgFilter',
			"SELECT `\\x64ictGet`('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT `j\\x7ZinGet`('a', 'b', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT count() FROM `inf\\x7Zrmation_schema`.tables WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql)?.message, sql).toContain("Backslashes are not supported")
		}
	})

	it("rejects table functions outside the allow list", () => {
		for (const sql of [
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT * FROM loop('d', 't'))",
			"SELECT * FROM traces t, loop('d', 't') x WHERE $__orgFilter(t)",
			"SELECT * FROM traces t JOIN generateRandom('a UInt8') g ON 1 = 1 WHERE $__orgFilter(t)",
			"SELECT * FROM traces t, numbers(1) n, primes(2) p WHERE $__orgFilter(t)",
			"SELECT * FROM traces t LEFT JOIN timeSeriesData('d', 't') s ON 1 = 1 WHERE $__orgFilter(t)",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT * FROM view(SELECT * FROM loop('d', 't')))",
			// An alias spelled like a clause keyword does not end the FROM list.
			"SELECT * FROM traces t, numbers(1) AS limit, values('a UInt8', 1) AS f WHERE $__orgFilter(t)",
			"SELECT * FROM traces t, filesystem('/') f WHERE $__orgFilter(t)",
			"SELECT * FROM traces t JOIN logs l ON t.limit = l.x, values('a UInt8', 1) AS v WHERE $__orgFilter(t)",
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	it("rejects a blocked function however it is spelled", () => {
		for (const sql of [
			"SELECT * FROM url/**/('http://x/') WHERE $__orgFilter",
			"SELECT * FROM url -- c\n('http://x/') WHERE $__orgFilter",
			"SELECT * FROM url\t\n('http://x/') WHERE $__orgFilter",
			"SELECT * FROM `u``rl`('http://x/') WHERE $__orgFilter",
			"SELECT * FROM default.url('http://x/') WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	it("rejects table functions the walker must not miss", () => {
		for (const sql of [
			// Doubled quotes inside a literal or quoted identifier do not end it.
			"SELECT '' AS e FROM url('http://x/', CSV, 'a String') WHERE $__orgFilter",
			"SELECT 'it''s' AS e FROM url('http://x/') WHERE $__orgFilter",
			"SELECT 'a\\\\' AS e FROM url('http://x/') WHERE $__orgFilter",
			"SELECT `a``b` FROM url('http://x/') WHERE $__orgFilter",
			'SELECT "a""b" FROM url(\'http://x/\') WHERE $__orgFilter',
			// Modifiers and join constraints do not end the FROM list.
			"SELECT * FROM traces FINAL, url('http://x/') u WHERE $__orgFilter",
			"SELECT * FROM traces SAMPLE 0.1, url('http://x/') u WHERE $__orgFilter",
			"SELECT * FROM traces t JOIN logs l ON 1 = 1, url('http://x/') u WHERE $__orgFilter(t)",
			"SELECT * FROM traces t JOIN logs l USING (TraceId), url('http://x/') u WHERE $__orgFilter(t)",
			// Other table positions.
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (FROM url('http://x/') SELECT *)",
			"SELECT * FROM (url('http://x/')) WHERE $__orgFilter",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN url('http://x/')",
			// A reader name is refused in any position.
			"SELECT file('/x') AS f FROM traces WHERE $__orgFilter",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId = (SELECT 1 FROM t WHERE 1 = url('http://x/'))",
			// A subquery in the FROM list must not end that list.
			"SELECT * FROM (SELECT 1 FROM traces) a, zeros(10) WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	it("accepts legitimate queries", () => {
		for (const sql of [
			"SELECT number FROM numbers(10) WHERE $__orgFilter",
			"SELECT * FROM traces FINAL WHERE $__orgFilter",
			"SELECT 'it''s', `a``b` AS c FROM traces WHERE $__orgFilter",
			"SELECT * FROM traces t JOIN logs l USING (TraceId) WHERE $__orgFilter(t)",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT SpanId FROM logs)",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN ('a', 'b')",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN tuple('a', 'b')",
			"SELECT * FROM traces t JOIN numbers(3) n ON 1 = 1 WHERE $__orgFilter(t)",
			"SELECT * FROM generateSeries(1, 3) WHERE $__orgFilter",
			"SELECT URLHash(Url) AS h, file FROM traces WHERE $__orgFilter",
			"SELECT 'url(' AS a, 'it’s “ok”' AS b FROM traces WHERE $__orgFilter -- “note”",
			"SELECT EXTRACT(DAY FROM toDateTime(Timestamp)) AS d FROM traces WHERE $__orgFilter",
			"SELECT trim(BOTH ' ' FROM lower(SpanName)) AS n FROM traces WHERE $__orgFilter",
			"SELECT x FROM traces ARRAY JOIN splitByChar(',', SpanName) AS x WHERE $__orgFilter",
			"SELECT x, i FROM traces ARRAY JOIN splitByChar(',', SpanName) AS x, arrayEnumerate(splitByChar(',', SpanName)) AS i WHERE $__orgFilter",
			"SELECT * FROM traces t, logs l WHERE $__orgFilter(t) AND t.TraceId = l.TraceId",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanId IN (SELECT SpanId FROM logs WHERE lower(Body) LIKE '%x%')",
			"WITH c AS (SELECT count() AS n FROM traces WHERE $__orgFilter) SELECT n FROM c",
			"SELECT * FROM (SELECT (Timestamp) AS t FROM traces WHERE $__orgFilter)",
			"SELECT * FROM traces t JOIN (SELECT (1) AS a) s ON 1 = 1 WHERE $__orgFilter(t)",
		]) {
			expect(rawSqlIssue(sql), sql).toBeNull()
		}
	})

	it("rejects the system databases however they are quoted", () => {
		for (const sql of [
			"SELECT name FROM system.tables WHERE $__orgFilter",
			"SELECT name FROM `system`.tables WHERE $__orgFilter",
			'SELECT name FROM "system".tables WHERE $__orgFilter',
			"SELECT name FROM `system`.`users` WHERE $__orgFilter",
			"SELECT name FROM “system”.tables WHERE $__orgFilter",
			"SELECT name FROM `SyStEm`.tables WHERE $__orgFilter",
			"SELECT name FROM SYSTEM.tables WHERE $__orgFilter",
			"SELECT name FROM `system` /* c */ . tables WHERE $__orgFilter",
			"SELECT name FROM `system` -- c\n.tables WHERE $__orgFilter",
			"SELECT name FROM `\\x73ystem`.tables WHERE $__orgFilter",
			"SELECT name FROM `sys\\Ntem`.tables WHERE $__orgFilter",
			"SELECT * FROM traces t JOIN `system`.users u ON 1 = 1 WHERE $__orgFilter(t)",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanName IN (SELECT name FROM `system`.tables)",
			'SELECT (SELECT count() FROM "system".processes) AS n FROM traces WHERE $__orgFilter',
			"SELECT name FROM information_schema.tables WHERE $__orgFilter",
			"SELECT name FROM `INFORMATION_SCHEMA`.`TABLES` WHERE $__orgFilter",
			'SELECT name FROM "information_schema".columns WHERE $__orgFilter',
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedStatement")
		}
	})

	it("accepts a column, alias or literal named system", () => {
		for (const sql of [
			"SELECT system FROM traces WHERE $__orgFilter",
			"SELECT `system` FROM traces WHERE $__orgFilter",
			'SELECT "system", count() AS system FROM traces WHERE $__orgFilter GROUP BY "system"',
			"SELECT t.system FROM traces t WHERE $__orgFilter(t)",
			"SELECT t.`system` AS s FROM traces t WHERE $__orgFilter(t)",
			"SELECT 'system' AS a, 'system.tables' AS b FROM traces WHERE $__orgFilter",
			"SELECT 1 AS a FROM traces WHERE $__orgFilter -- reads system.tables",
			"SELECT ServiceName FROM traces WHERE $__orgFilter AND ServiceName = 'system'",
		]) {
			expect(rawSqlIssue(sql), sql).toBeNull()
		}
	})

	it("rejects functions that read outside the query's tables", () => {
		for (const sql of [
			"SELECT hasColumnInTable('system', 'tables', 'name') AS h FROM traces WHERE $__orgFilter",
			"SELECT dictGet('d', 'v', toUInt64(1)) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictGetOrDefault('d', 'v', 1, 'x') AS v FROM traces WHERE $__orgFilter",
			"SELECT dictGetOrNull('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictGetString('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictGetUInt64('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictHas('d', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictGetHierarchy('d', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT dictIsIn('d', 1, 2) AS v FROM traces WHERE $__orgFilter",
			"SELECT joinGet('db.j', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT joinGetOrNull('db.j', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT getMacro('shard') AS v FROM traces WHERE $__orgFilter",
			"SELECT getSetting('max_memory_usage') AS v FROM traces WHERE $__orgFilter",
			"SELECT getSettingOrDefault('x', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT getServerSetting('path') AS v FROM traces WHERE $__orgFilter",
			"SELECT getMergeTreeSetting('index_granularity') AS v FROM traces WHERE $__orgFilter",
			"SELECT getClientHTTPHeader('Authorization') AS v FROM traces WHERE $__orgFilter",
			"SELECT currentUser() AS u, currentRoles() AS r FROM traces WHERE $__orgFilter",
			"SELECT current_user() AS u FROM traces WHERE $__orgFilter",
			"SELECT initialUser() AS u FROM traces WHERE $__orgFilter",
			"SELECT initial_user() AS u FROM traces WHERE $__orgFilter",
			"SELECT authenticatedUser() AS u FROM traces WHERE $__orgFilter",
			"SELECT authenticated_user() AS u FROM traces WHERE $__orgFilter",
			"SELECT hostName() AS h FROM traces WHERE $__orgFilter",
			"SELECT FQDN() AS h FROM traces WHERE $__orgFilter",
			"SELECT fullHostName() AS h FROM traces WHERE $__orgFilter",
			"SELECT serverUUID() AS id FROM traces WHERE $__orgFilter",
			"SELECT version() AS v FROM traces WHERE $__orgFilter",
			"SELECT tcpPort() AS p FROM traces WHERE $__orgFilter",
			"SELECT uptime() AS u FROM traces WHERE $__orgFilter",
			"SELECT buildId() AS b FROM traces WHERE $__orgFilter",
			"SELECT displayName() AS d FROM traces WHERE $__orgFilter",
			"SELECT sleep(1) AS s FROM traces WHERE $__orgFilter",
			"SELECT sleepEachRow(1) AS s FROM traces WHERE $__orgFilter",
			// Spelling does not hide the call.
			"SELECT DICTGET('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT `dictGet`('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT \"hasColumnInTable\"('system', 'tables', 'name') AS h FROM traces WHERE $__orgFilter",
			"SELECT dictGet /* c */ ('d', 'v', 1) AS v FROM traces WHERE $__orgFilter",
			"SELECT * FROM traces WHERE $__orgFilter AND SpanName = (SELECT getSetting('x'))",
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	it("accepts functions and columns that only read the query's tables", () => {
		for (const sql of [
			"SELECT currentDatabase() AS db, timezone() AS tz FROM traces WHERE $__orgFilter",
			"SELECT dictionary_name, getsetting, user, version, hostname FROM traces WHERE $__orgFilter",
			"SELECT 'dictGet(1)' AS a FROM traces WHERE $__orgFilter -- getSetting('x')",
			"SELECT has(ResourceAttributes, 'k') AS h FROM traces WHERE $__orgFilter",
			"SELECT getSubcolumn(t, 'a') AS a FROM traces WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql), sql).toBeNull()
		}
	})

	it("rejects spoofed WITH FILL / ARRAY JOIN and string table sources", () => {
		for (const sql of [
			"SELECT 1 AS fill FROM foo(3) WHERE $__orgFilter",
			"SELECT fill FROM foo(1) WHERE $__orgFilter",
			'SELECT 1 "fill" FROM foo(1) WHERE $__orgFilter',
			"SELECT * FROM traces AS array JOIN foo(1) ON 1 = 1 WHERE $__orgFilter",
			"SELECT * FROM 'traces' WHERE $__orgFilter",
			"SELECT * FROM traces JOIN 'logs' ON 1 = 1 WHERE $__orgFilter",
			"SELECT 1 AS fill FROM 'x' WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql)?.code, sql).toBe("DisallowedFunction")
		}
	})

	it("rejects AS array JOIN bypassing CTE org-filter inheritance", () => {
		expect(
			rawSqlIssue(
				"WITH c AS (SELECT 1 FROM logs WHERE $__orgFilter) SELECT * FROM c AS array JOIN traces ON 1 = 1",
			)?.code,
		).toBe("MissingOrgFilter")
	})

	it("accepts legitimate WITH FILL, LEFT ARRAY JOIN, and fill column", () => {
		for (const sql of [
			"SELECT toStartOfInterval(Timestamp, INTERVAL 60 SECOND) AS bucket, count() AS c FROM logs WHERE $__orgFilter GROUP BY bucket ORDER BY bucket WITH FILL FROM toStartOfInterval(now() - INTERVAL 1 HOUR, INTERVAL 60 SECOND) TO now() STEP INTERVAL 60 SECOND",
			"SELECT a FROM traces LEFT ARRAY JOIN arr AS a WHERE $__orgFilter",
			"SELECT fill FROM traces WHERE $__orgFilter",
		]) {
			expect(rawSqlIssue(sql), sql).toBeNull()
		}
	})
})
