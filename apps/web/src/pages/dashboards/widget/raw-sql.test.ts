import { expect, it } from "vitest"
import { isRunnableSql, type RawSqlState } from "./raw-sql"

const UNBOUNDED = "SELECT count() AS value FROM logs WHERE $__orgFilter"
const BOUNDED = "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"

const stateOf = (initial: string, draft: string): RawSqlState => ({
	draft: { sql: draft, granularitySeconds: null },
	staged: { sql: draft, granularitySeconds: null },
	initial: { sql: initial, granularitySeconds: null },
	isCollapsed: false,
})

it("isRunnableSql", () => {
	// keeps a widget saved without a time filter runnable while its SQL is untouched
	expect.soft(isRunnableSql(stateOf(UNBOUNDED, UNBOUNDED))).toBe(true)

	// requires a time filter once the SQL is edited
	expect.soft(isRunnableSql(stateOf(UNBOUNDED, `${UNBOUNDED} AND ServiceName = 'api'`))).toBe(false)
	expect.soft(isRunnableSql(stateOf(UNBOUNDED, BOUNDED))).toBe(true)
})
