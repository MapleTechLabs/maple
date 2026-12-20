import { assert, it } from "@effect/vitest"
import { Schema } from "effect"
import { PgText, toPgText } from "./pg-text"

it("PgText", () => {
	// decode strips NUL bytes, which Postgres text refuses
	assert.strictEqual(toPgText("failed at position 1 (\u0000\u0000): \u0000x"), "failed at position 1 (): x")

	// decode caps length and says how much was dropped
	assert.strictEqual(Schema.decodeSync(PgText(4))("abcdefghij"), "abcd…[truncated 6 chars]")
})
