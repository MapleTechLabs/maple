import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { MAPLE_DB_BINDING, readMapleDbBinding } from "./worker-runtime.ts"

describe("readMapleDbBinding", () => {
	it("treats missing or unusable MAPLE_DB bindings as absent", () => {
		for (const [_label, binding] of [
			["a string", "postgres://somewhere/maple"],
			["null", null],
			["undefined", undefined],
			["an object missing connectionString", { host: "h", port: 5432, database: "d" }],
			[
				"an object with a blank connectionString",
				{ connectionString: "", host: "h", port: 5432, database: "d" },
			],
			[
				"an object with a non-numeric port",
				{ connectionString: "postgres://x", host: "h", port: "5432", database: "d" },
			],
		] as const) {
			expect
				.soft(readMapleDbBinding({ [MAPLE_DB_BINDING]: binding }), String(_label))
				.toStrictEqual(Option.none())
		}
	})
})
