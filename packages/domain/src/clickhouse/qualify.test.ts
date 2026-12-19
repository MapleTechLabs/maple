import { describe, expect, it } from "vitest"
import { qualifyStatementForDatabase } from "./qualify"

describe("qualifyStatementForDatabase", () => {
	it("escapes backticks and backslashes in database identifiers", () => {
		expect(
			qualifyStatementForDatabase("DELETE FROM product_events WHERE Source = 'browser'", "x\\`db"),
		).toBe("DELETE FROM `x\\\\``db`.`product_events` WHERE Source = 'browser'")
	})
})
