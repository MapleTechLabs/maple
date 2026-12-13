import { assert, describe, it } from "@effect/vitest"
import { MAX_RAW_SQL_RESULT_BYTES, MAX_RAW_SQL_RESULT_ROWS } from "@maple/domain/raw-sql"
import { prepareStatement } from "./prepare-statement"

describe("prepareStatement", () => {
	for (const backend of ["tinybird", "tinybird-gateway", "clickhouse", "chdb"] as const) {
		const tinybird = backend === "tinybird" || backend === "tinybird-gateway"
		it(`applies the ${backend} wire format to a statement without FORMAT`, () => {
			const { statement } = prepareStatement("SELECT 1", backend, "trusted", { profile: "list" })
			assert.include(statement.text, "SETTINGS")
			if (backend === "tinybird") assert.match(statement.text, /SETTINGS .*\nFORMAT JSON$/)
			else assert.notInclude(statement.text, "FORMAT")
		})
		it(`normalizes an existing FORMAT for ${backend}`, () => {
			const { statement } = prepareStatement("SELECT 1 FORMAT JSON", backend, "trusted")
			assert.strictEqual(statement.format, backend === "tinybird" ? "FORMAT JSON" : undefined)
		})
		it(`filters restricted settings for ${backend}`, () => {
			const { statement } = prepareStatement("SELECT 1", backend, "trusted", {
				profile: "aggregation",
				settings: { maxBlockSize: 512 },
			})
			if (tinybird) assert.notInclude(statement.text, "max_block_size")
			else assert.include(statement.text, "max_block_size=512")
			assert.notInclude(statement.text, "cancel_http_readonly_queries_on_client_close")
		})
	}
	it("applies raw response caps and sends read-only ClickHouse settings separately", () => {
		const { statement, driverOptions, attemptTimeoutMs } = prepareStatement(
			"SELECT 1",
			"clickhouse",
			"raw",
			{ profile: "rawInteractive" },
		)
		assert.notInclude(statement.text, "SETTINGS")
		assert.strictEqual(driverOptions.readOnly?.settings.max_execution_time, 10)
		assert.strictEqual(attemptTimeoutMs, 15000)
		assert.deepStrictEqual(driverOptions.responseLimits, {
			maxRows: MAX_RAW_SQL_RESULT_ROWS,
			maxBytes: MAX_RAW_SQL_RESULT_BYTES,
		})
	})
	it("honors explicit budgets independently of the unbounded profile", () => {
		const limits = { maxRows: 1, maxBytes: 1024 }
		const prepared = prepareStatement(
			"SELECT 1",
			"clickhouse",
			"trusted",
			{ profile: "unbounded" },
			limits,
		)
		assert.isUndefined(prepared.attemptTimeoutMs)
		assert.deepStrictEqual(prepared.driverOptions, { responseLimits: limits })
	})
})
