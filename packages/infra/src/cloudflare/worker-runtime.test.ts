import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { MAPLE_DB_BINDING, readMapleDbBinding } from "./worker-runtime.ts"

describe("readMapleDbBinding", () => {
	it.each([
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
	])("reads absent when MAPLE_DB is %s, rather than throwing", (_label, binding) => {
		expect(readMapleDbBinding({ [MAPLE_DB_BINDING]: binding })).toStrictEqual(Option.none())
	})
})
