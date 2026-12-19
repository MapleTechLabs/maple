import { describe, expect, it } from "vitest"
import { computeSchemaDiff, type ActualTable, type DesiredSchema, type DesiredTable } from "./diff"
import { Array as Arr } from "effect"

const desiredTable = (name: string, columns: ReadonlyArray<readonly [string, string]>): DesiredTable => ({
	name,
	kind: "table",
	columns: Arr.map(columns, ([colName, type]) => ({ name: colName, type })),
	createStatement: `CREATE TABLE ${name} (...)`,
})

const desiredMv = (name: string): DesiredTable => ({
	name,
	kind: "materialized_view",
	columns: [],
	createStatement: `CREATE MATERIALIZED VIEW ${name} TO foo AS SELECT 1`,
})

const actualTable = (name: string, columns: ReadonlyArray<readonly [string, string]>): ActualTable => ({
	name,
	kind: "table",
	columns: Arr.map(columns, ([colName, type]) => ({ name: colName, type })),
})

const actualMap = (...tables: ReadonlyArray<ActualTable>): Map<string, ActualTable> =>
	new Map(Arr.map(tables, (t) => [t.name, t]))

describe("computeSchemaDiff", () => {
	it("handles a mixed result across multiple tables", () => {
		const desired: DesiredSchema = {
			tables: [
				desiredTable("logs", [
					["OrgId", "LowCardinality(String)"],
					["Body", "String"],
				]),
				desiredTable("metrics", [["OrgId", "LowCardinality(String)"]]),
				desiredMv("logs_hourly"),
			],
		}
		const result = computeSchemaDiff(
			desired,
			actualMap(
				actualTable("logs", [
					["OrgId", "LowCardinality(String)"],
					["Body", "String"],
				]),
				actualTable("metrics", [
					["OrgId", "LowCardinality(String)"],
					["legacy", "String"],
				]),
			),
		)
		expect(result).toEqual([
			{ status: "up_to_date", name: "logs", kind: "table" },
			{
				status: "drifted",
				name: "metrics",
				kind: "table",
				columnDrifts: [{ kind: "extra", column: "legacy", actualType: "String" }],
			},
			{ status: "missing", name: "logs_hourly", kind: "materialized_view" },
		])
	})
})
