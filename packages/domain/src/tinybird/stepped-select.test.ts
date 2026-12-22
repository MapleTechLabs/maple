import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { steppedSelectSql } from "./stepped-select"

const flat = (sql: string) => Str.trim(Str.replace(/\s+/g, " ")(sql))

const spec = {
	table: "traces",
	tableColumns: ["OrgId", "Name", "Status", "Unread"],
	steps: [
		{ where: "Status = 'Error'", columns: { _a: "lower(Name)", _unread: "upper(Name)" } },
		{ where: "_a != ''", columns: { _b: "length(_a)", _c: "_b + 1" } },
	],
}

describe("steppedSelectSql", () => {
	it("nests a step per subquery and carries only what is read later", () => {
		expect(flat(steppedSelectSql({ ...spec, select: " OrgId, _c AS C", where: "_c > 1" }))).toBe(
			"SELECT OrgId, _c AS C FROM ( SELECT OrgId, length(_a) AS _b, _b + 1 AS _c FROM ( " +
				"SELECT OrgId, lower(Name) AS _a FROM traces WHERE Status = 'Error' ) WHERE _a != '' ) WHERE _c > 1",
		)
	})

	it("leaves out an expression nothing reads, and what only it read", () => {
		const sql = flat(steppedSelectSql({ ...spec, select: " _b AS B" }))
		expect(sql).not.toContain("_c")
		expect(sql).not.toContain("_unread")
		expect(sql).not.toContain("OrgId")
	})
})
