import { describe, expect, it } from "vitest"

import { parseTables, quoteIdentifier, tablePreviewSql, toCsv } from "./query-console"

describe("query console helpers", () => {
	it("neutralizes spreadsheet formulas in text but not negative numbers", () => {
		const csv = toCsv([
			{ a: '=HYPERLINK("x")', b: -5 },
			{ a: "+1", b: "@cmd" },
		])
		expect(csv).toBe('a,b\r\n"\'=HYPERLINK(""x"")",-5\r\n\'+1,\'@cmd\r\n')
	})

	it("quotes table names only when needed", () => {
		expect(quoteIdentifier("traces")).toBe("traces")
		expect(quoteIdentifier("odd-name")).toBe("`odd-name`")
		expect(tablePreviewSql("logs")).toBe("SELECT *\nFROM logs\nWHERE OrgId = 'local'\nLIMIT 100")
	})

	it("escapes every backtick and backslash in a quoted table name", () => {
		expect(quoteIdentifier("a\\``b\\c")).toBe("`a\\\\\\`\\`b\\\\c`")
	})

	it("parses system.tables rows", () => {
		expect(
			parseTables([{ name: "logs", total_rows: "12" }, { name: "v", total_rows: null }, { x: 1 }]),
		).toEqual([
			{ name: "logs", totalRows: 12 },
			{ name: "v", totalRows: null },
		])
	})
})
