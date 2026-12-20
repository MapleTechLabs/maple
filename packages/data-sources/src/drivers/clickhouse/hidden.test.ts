import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { hiddenEntryIssue } from "./hidden"

const HIDDEN = ["shop.payments"]
const issue = (sql: string, hidden: ReadonlyArray<string> = HIDDEN, database = "shop") =>
	hiddenEntryIssue(sql, hidden, database)

describe("hiddenEntryIssue", () => {
	it("refuses hidden table references", () => {
		for (const [how, sql] of [
			["by its full name", "SELECT count() FROM shop.payments"],
			["by its table name alone", "SELECT count() FROM payments"],
			["in another case", "SELECT count() FROM Shop.PAYMENTS"],
			["in backticks", "SELECT count() FROM `shop`.`payments`"],
			["in double quotes", 'SELECT count() FROM "shop"."payments"'],
			["with space around the dot", "SELECT count() FROM shop . payments"],
			["with a comment inside the name", "SELECT count() FROM shop./* x */payments"],
			["right after the keyword", "SELECT count() FROM`payments`"],
			[
				"in a join",
				"SELECT count() FROM shop.orders AS o JOIN shop.payments AS p ON o.id = p.order_id",
			],
			["in a subquery", "SELECT * FROM (SELECT amount FROM payments)"],
			["as a column qualifier", "SELECT payments.amount FROM shop.orders"],
			["in an IN set", "SELECT count() FROM shop.orders WHERE id IN shop.payments"],
		] as const) {
			expect.soft(issue(sql), how).toContain("hid from agents")
		}

		// says which name in the query matched, and how to mean something else by a bare one
		const bare = issue("SELECT count() FROM shop.orders AS payments")
		expect.soft(bare).toContain("`payments` names a table")
		expect.soft(bare).toContain("`alias.payments`")
		expect.soft(issue("SELECT count() FROM shop.payments")).toContain("`shop.payments` names a table")

		// allows visible tables
		for (const [what, sql] of [
			["a visible table", "SELECT count() FROM shop.orders WHERE $__timeFilter(created_at)"],
			["the same table name in another database", "SELECT count() FROM analytics.payments"],
			["the name inside a string", "SELECT count() FROM shop.orders WHERE kind = 'shop.payments'"],
			["the name inside a comment", "SELECT count() FROM shop.orders -- not shop.payments\n"],
			["a longer name that contains it", "SELECT count() FROM shop.payments_daily"],
			["a column of a visible table spelled like the database", "SELECT o.shop FROM shop.orders AS o"],
			["a qualified column spelled like the table", "SELECT o.payments FROM shop.orders AS o"],
		] as const) {
			expect.soft(issue(sql), what).toBeNull()
		}

		// reads a bare name in the connection's own database only
		// `payments` here is `analytics.payments`, which nobody hid.
		expect.soft(issue("SELECT count() FROM payments", HIDDEN, "analytics")).toBeNull()
		expect.soft(issue("SELECT p.amount FROM payments AS p", HIDDEN, "analytics")).toBeNull()
		expect
			.soft(issue("SELECT count() FROM shop.payments", HIDDEN, "analytics"))
			.toContain("hid from agents")
		expect.soft(issue("SELECT count() FROM payments", HIDDEN, "SHOP")).toContain("hid from agents")

		// never takes a function call for a hidden table of the same name
		const hidden = ["shop.count", "shop.sum"]
		expect.soft(issue("SELECT count(), sum(total) FROM shop.orders", hidden)).toBeNull()
		expect.soft(issue("SELECT count ( * ) FROM shop.orders", hidden)).toBeNull()
		expect.soft(issue("SELECT * FROM count", hidden)).toContain("hid from agents")
		expect.soft(issue("SELECT * FROM shop.count", hidden)).toContain("hid from agents")

		// refuses catalogs that reveal hidden tables
		for (const [what, sql] of [
			["system.tables", "SELECT name FROM system.tables WHERE database = 'shop'"],
			["system.columns, quoted", "SELECT name FROM `system`.`columns`"],
			["system with a comment before the dot", "SELECT name FROM system/**/.tables"],
			["information_schema", "SELECT table_name FROM INFORMATION_SCHEMA.TABLES"],
			["information_schema in lower case", "SELECT table_name FROM information_schema.tables"],
		] as const) {
			expect.soft(issue(sql), what).toContain("those databases list them")
		}

		// refuses every query when the connection's own database is the system one
		expect.soft(issue("SELECT name FROM tables", HIDDEN, "system")).toContain("`system`")
	})

	it("still lets a column called system through", () => {
		expect.soft(issue("SELECT system FROM shop.orders")).toBeNull()
		expect.soft(issue("SELECT o.system FROM shop.orders AS o")).toBeNull()

		// refuses metadata commands in subqueries
		for (const [keyword, sql] of [
			["EXPLAIN", "SELECT * FROM (EXPLAIN SELECT * FROM shop.orders_view)"],
			["EXPLAIN", "SELECT * FROM ( /* plan */ explain indexes = 1 SELECT 1)"],
			["EXPLAIN", "WITH plan AS (EXPLAIN (SELECT * FROM shop.orders_view)) SELECT * FROM plan"],
			["DESCRIBE", "SELECT * FROM (DESCRIBE shop.orders_view)"],
			["DESC", "SELECT * FROM (DESC TABLE shop.orders_view)"],
			["SHOW", "SELECT * FROM (SHOW CREATE TABLE shop.orders_view)"],
		] as const) {
			expect.soft(issue(sql), keyword).toContain(`\`${keyword}\` in a subquery`)
		}

		// lets a column named like one of those statements through
		expect.soft(issue("SELECT max(show), count(desc), (explain) FROM shop.orders")).toBeNull()
		expect.soft(issue("SELECT `show` FROM shop.orders ORDER BY (id) DESC")).toBeNull()

		// refuses hidden table names in strings
		for (const [where, sql] of [
			["after a clause word used as an alias", "SELECT card FROM numbers(1) select, 'payments'"],
			["after a quoted clause word", "SELECT card FROM numbers(1) `limit`, 'payments'"],
			[
				"after a join condition naming a clause word",
				"SELECT card FROM orders AS a JOIN kw AS b ON a.id = b.id AND limit = 0, 'payments'",
			],
			["after SAMPLE and OFFSET", "SELECT card FROM s SAMPLE 1 OFFSET 0, 'payments'"],
			["spelled with a hex escape", "SELECT card FROM numbers(1) select, 'pay\\x6dents'"],
			["in another case", "SELECT card FROM numbers(1) select, 'PAYMENTS'"],
			[
				"with a doubled quote in a neighbour",
				"SELECT 'it''s' AS s, card FROM numbers(1) select, 'payments'",
			],
		] as const) {
			expect.soft(issue(sql), where).toContain("equals the name of a table an admin hid from agents")
		}

		// refuses that string as a plain value too, and says it is the value that matches
		expect
			.soft(issue("SELECT count() FROM orders WHERE name = 'payments'"))
			.toContain("even as a plain value in a filter")

		// allows unrelated strings
		for (const [what, sql] of [
			["a visible table's name", "SELECT count() FROM orders WHERE name = 'orders'"],
			[
				"a longer value that contains the hidden name",
				"SELECT count() FROM orders WHERE name = 'payments_2026'",
			],
			[
				"a LIKE pattern with escaped wildcards",
				"SELECT count() FROM orders WHERE name LIKE '100\\%\\_off'",
			],
			[
				"the hidden table's full name, which a string never resolves",
				"SELECT 'shop.payments' AS label FROM orders",
			],
		] as const) {
			expect.soft(issue(sql), what).toBeNull()
		}

		// reads a string against the connection's own database only
		expect.soft(issue("SELECT card FROM numbers(1) select, 'payments'", HIDDEN, "analytics")).toBeNull()
	})

	it("refuses strings containing hidden references", () => {
		for (const [what, sql] of [
			["\\x without two hex digits", "SELECT count() FROM orders WHERE name = 'pay\\x6gents'"],
			[
				"a backslash before an unknown letter, read either way",
				"SELECT card FROM numbers(1) select, 'pay\\ments'",
			],
		] as const) {
			expect.soft(issue(sql), what).not.toBeNull()
		}

		// leaves a backslash in a string literal alone
		expect
			.soft(issue("SELECT count() FROM shop.orders WHERE note = 'a\\'b' AND kind = 'x\\\\y'"))
			.toBeNull()

		// refuses indirect table reads
		for (const [name, sql] of [
			["dictget", "SELECT dictGet('shop.payments_dict', 'amount', toUInt64(1))"],
			["dictgetordefault", "SELECT dictGetOrDefault('d', 'a', toUInt64(1), 0) FROM shop.orders"],
			["joinget", "SELECT joinGet('shop.payments_join', 'amount', 1)"],
		] as const) {
			expect
				.soft(issue(sql), name)
				.toContain(`\`${name}\` reads a table or dictionary named by a string`)
		}
		{
			// matches a hidden table whose own name holds a dot
			const hidden = ["shop.audit.log"]
			expect.soft(issue("SELECT * FROM shop.`audit.log`", hidden)).toContain("hid from agents")
			expect.soft(issue("SELECT * FROM `audit.log`", hidden)).toContain("hid from agents")
			expect.soft(issue("SELECT * FROM shop.audit", hidden)).toBeNull()
		}

		// matches a hidden table named with digits or a dollar sign, written bare
		expect.soft(issue("SELECT * FROM 2024_events", ["shop.2024_events"])).toContain("hid from agents")
		expect.soft(issue("SELECT * FROM pay$x", ["shop.pay$x"])).toContain("hid from agents")
		expect.soft(issue("SELECT * FROM shop.60", ["shop.60"])).toContain("hid from agents")
		expect.soft(issue("SELECT 60 FROM shop.orders", ["shop.60"])).toBeNull()

		{
			// gives the same verdicts on a long query against a catalog with thousands of hidden tables
			const hidden = Arr.makeBy(2_000, (i) => `shop.hidden_${i}`)
			const visible = Arr.join(
				Arr.makeBy(1_500, (i) => `SELECT a.b.c_${i}, o.id FROM shop.orders AS o`),
				" UNION ALL ",
			)
			expect.soft(visible.length).toBeGreaterThan(30_000)
			expect.soft(issue(visible, hidden)).toBeNull()
			expect
				.soft(issue(`${visible} UNION ALL SELECT 1, id FROM hidden_1999`, hidden))
				.toContain("`hidden_1999` names a table")
			expect
				.soft(issue(`${visible} UNION ALL SELECT 1, id FROM x.shop.hidden_7`, hidden))
				.toContain("`shop.hidden_7` names a table")
		}

		// checks nothing on a source with no hidden entries
		expect.soft(issue("SELECT name FROM system.tables", [])).toBeNull()
		expect.soft(issue("SELECT * FROM (EXPLAIN SELECT 1)", [])).toBeNull()
	})
})
