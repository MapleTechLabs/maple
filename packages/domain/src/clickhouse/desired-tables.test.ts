import { expect, it } from "vitest"
import { parseDesiredTables } from "./desired-tables"

it("keeps the original DDL but excludes optional search columns and migration steps from drift checks", () => {
	const table =
		"CREATE TABLE logs (Body String, ResourceAttributeItems Array(String)) ENGINE = MergeTree ORDER BY tuple()"
	const view = "CREATE MATERIALIZED VIEW example TO logs AS SELECT Body FROM logs"
	const desired = parseDesiredTables([
		table,
		view,
		"ALTER TABLE logs ADD COLUMN n UInt8",
		{ kind: "drop-unkeyed-column", table: "logs", column: "Body" },
	])
	expect(desired).toEqual([
		{
			name: "logs",
			kind: "table",
			columns: [expect.objectContaining({ name: "Body", type: "String" })],
			createStatement: table,
		},
		{ name: "example", kind: "materialized_view", columns: [], createStatement: view },
	])
})
