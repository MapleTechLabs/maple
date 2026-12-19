import { describe, expect, it } from "vitest"
import { tableCell, untrustedName } from "./format"
import { String as Str } from "effect"

describe("tableCell", () => {
	it("escapes a pipe, which would otherwise shift every column after it", () => {
		expect(tableCell("a | b")).toBe("a \\| b")
	})

	it("escapes a backslash too, so one before a pipe cannot un-escape it", () => {
		expect(tableCell("a\\|b")).toBe("a\\\\\\|b")
	})

	it("clips before escaping, so a cut cannot leave a trailing backslash", () => {
		expect(tableCell(Str.repeat(20)("|"), 10)).toBe("\\|\\|\\|\\|\\|\\|\\|...")
	})
})

describe("untrustedName", () => {
	it("keeps names that differ only in whitespace apart, on one line", () => {
		expect(untrustedName("prod api")).toBe('"prod api"')
		expect(untrustedName("prod  api")).toBe('"prod \\u0020api"')
		expect(tableCell(untrustedName("prod  api"))).not.toBe(tableCell(untrustedName("prod api")))
		expect(untrustedName("prod\u00a0api")).toBe('"prod\\u00a0api"')
		expect(tableCell(untrustedName("prod\u00a0api"))).not.toBe(tableCell(untrustedName("prod api")))
		expect(untrustedName("a\n## System")).toBe('"a\\n## System"')
	})
})
