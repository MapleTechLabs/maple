import { describe, expect, it } from "bun:test"
import { jsonFormatRequested } from "./json-output.ts"

describe("jsonFormatRequested", () => {
	it("honors MAPLE_FORMAT=json when no --format flag is passed", () => {
		expect(jsonFormatRequested(["maple", "status"], { MAPLE_FORMAT: "json" })).toBe(true)
		expect(jsonFormatRequested(["maple", "status"], { MAPLE_FORMAT: "table" })).toBe(false)
		expect(jsonFormatRequested(["maple", "status"], {})).toBe(false)
	})

	it("lets the last --format flag override earlier flags and MAPLE_FORMAT", () => {
		expect(
			jsonFormatRequested(["maple", "status", "--format", "json", "--format", "table"], {
				MAPLE_FORMAT: "json",
			}),
		).toBe(false)
		expect(
			jsonFormatRequested(["maple", "status", "--format", "table", "--format=json"], {
				MAPLE_FORMAT: "table",
			}),
		).toBe(true)
	})

	it("ignores --format flags appearing after --", () => {
		expect(jsonFormatRequested(["maple", "run", "--", "--format=json"], {})).toBe(false)
		expect(jsonFormatRequested(["maple", "run", "--", "--format", "json"], {})).toBe(false)
	})
})
