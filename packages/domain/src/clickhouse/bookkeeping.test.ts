import { describe, expect, it } from "vitest"
import {
	quoteClickHouseIdentifier,
	quoteClickHouseString,
	recordFeatureSql,
	recordMigrationSql,
} from "./bookkeeping"

it("quoteClickHouseString", () => {
	// escapes backslashes, single quotes, and backslash+quote breakout sequences
	expect.soft(quoteClickHouseString("a\\b")).toBe("'a\\\\b'")
	expect.soft(quoteClickHouseString("it's")).toBe("'it\\'s'")
	expect.soft(quoteClickHouseString("x\\' OR 1=1 --")).toBe("'x\\\\\\' OR 1=1 --'")
	expect.soft(quoteClickHouseString("trailing\\")).toBe("'trailing\\\\'")
	expect.soft(quoteClickHouseString("a\\\\'b")).toBe("'a\\\\\\\\\\'b'")

	// escapes semicolons and parameter placeholders
	expect.soft(quoteClickHouseString("a; DROP TABLE traces")).toBe("'a\\x3B DROP TABLE traces'")
	expect.soft(quoteClickHouseString("__PARAM_0__")).toBe("'\\x5F_PARAM_0__'")
})

describe("quoteClickHouseIdentifier", () => {
	it("escapes backticks, backslashes, and backslash+backtick sequences", () => {
		expect(quoteClickHouseIdentifier("maple")).toBe("`maple`")
		expect(quoteClickHouseIdentifier("ma`ple")).toBe("`ma``ple`")
		expect(quoteClickHouseIdentifier("a\\b")).toBe("`a\\\\b`")
		expect(quoteClickHouseIdentifier("x\\` OR 1=1")).toBe("`x\\\\`` OR 1=1`")
	})
})

describe("bookkeeping SQL builders", () => {
	it("escapes backslashes and single quotes in migration and feature records", () => {
		expect(recordMigrationSql(42, "fix x\\' OR 1=1 --")).toBe(
			"INSERT INTO `_maple_schema_migrations` (version, description) VALUES (42, 'fix x\\\\\\' OR 1=1 --')",
		)
		expect(recordFeatureSql("feat\\'id", 2, "desc\\with'quotes")).toBe(
			"INSERT INTO `_maple_schema_features` (id, revision, description) VALUES ('feat\\\\\\'id', 2, 'desc\\\\with\\'quotes')",
		)
	})
})
