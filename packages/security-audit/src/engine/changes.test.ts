import { describe, expect, it } from "vitest"
import { changedMatcher, EVERYTHING_CHANGED } from "./changes"

describe("changedMatcher", () => {
	const changed = changedMatcher(["src/a/y.ts", "README.md"])

	it("counts a directory as changed when a file under it changed", () => {
		expect
			.soft([changed(["src/a"]), changed(["src/a/"]), changed(["src/ab"])])
			.toEqual([true, true, false])

		// matches files exactly
		expect.soft([changed(["README.md"]), changed(["src/a/x.ts"])]).toEqual([true, false])

		// treats an unreadable diff as everything changed
		expect.soft(changedMatcher([EVERYTHING_CHANGED])(["anything.ts"])).toBe(true)
	})
})
