import { expect, test } from "bun:test"
import { count, runName } from "./options.ts"

test("--runs and --jobs take whole numbers of 1 or more", () => {
	expect(count("--runs", "12")).toBe(12)
	for (const text of ["0", "-1", "1.5", "abc", "", "1e3", " 1"])
		expect(() => count("--runs", text)).toThrow("--runs takes a whole number")
})

test("a retry gets its own name", () => {
	expect([0, 1, 2].map((retry) => runName("case", 3, retry))).toEqual([
		"case-3",
		"case-3-retry1",
		"case-3-retry2",
	])
})
