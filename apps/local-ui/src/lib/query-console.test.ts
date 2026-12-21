import { LocalQueryMalformedResponse } from "@maple/query-engine/local"
import { expect, it } from "vitest"

import { describeQueryError, parseTables, quoteIdentifier, tablePreviewSql, toCsv } from "./query-console"

it("query console helpers", () => {
	// neutralizes spreadsheet formulas in text but not negative numbers
	const csv = toCsv([
		{ a: '=HYPERLINK("x")', b: -5 },
		{ a: "+1", b: "@cmd" },
	])
	expect.soft(csv).toBe('a,b\r\n"\'=HYPERLINK(""x"")",-5\r\n\'+1,\'@cmd\r\n')

	// quotes table names only when needed
	expect.soft(quoteIdentifier("traces")).toBe("traces")
	expect.soft(quoteIdentifier("odd-name")).toBe("`odd-name`")
	expect.soft(tablePreviewSql("logs")).toBe("SELECT *\nFROM logs\nWHERE OrgId = 'local'\nLIMIT 100")

	// escapes every backtick and backslash in a quoted table name
	expect.soft(quoteIdentifier("a\\``b\\c")).toBe("`a\\\\\\`\\`b\\\\c`")

	// parses system.tables rows
	expect
		.soft(parseTables([{ name: "logs", total_rows: "12" }, { name: "v", total_rows: null }, { x: 1 }]))
		.toEqual([
			{ name: "logs", totalRows: 12 },
			{ name: "v", totalRows: null },
		])

	// describes unknown/malformed query failures through structured failures instead of raw String(err)
	expect.soft(describeQueryError(new LocalQueryMalformedResponse({ message: "not JSON" }))).toEqual({
		title: "Couldn't read local response",
		detail: "Maple Local returned data in an unexpected format.",
	})
	const unknown = describeQueryError("postgres://secret@internal failed")
	expect.soft(unknown.detail).not.toContain("postgres")
})
