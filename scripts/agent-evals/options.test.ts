import { expect, test } from "bun:test"
import { count, runName, verdictOf } from "./options.ts"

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

test("a run that cannot be read is void with its reason, whatever the checks say", () => {
	const run = { refused: undefined, answer: "Done.", exitCode: 0, checks: { done: true, tidy: true } }
	expect(verdictOf(run)).toEqual({ finished: true, passed: true, text: "pass" })
	expect(verdictOf({ ...run, checks: { done: true, tidy: false } }).text).toBe("FAIL (tidy)")
	expect(verdictOf({ ...run, answer: "" }).text).toBe("VOID")
	expect(verdictOf({ ...run, exitCode: 1 }).finished).toBe(false)
	for (const checks of [run.checks, { done: false }])
		expect(verdictOf({ ...run, checks, refused: "its .git holds a link, x" })).toEqual({
			finished: false,
			passed: false,
			text: "VOID (cannot be read: its .git holds a link, x)",
		})
})
