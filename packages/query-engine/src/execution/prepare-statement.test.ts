import { assert, describe, it } from "@effect/vitest"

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
})
