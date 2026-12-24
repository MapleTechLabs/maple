import { Array as Arr, Option } from "effect"
import { assert, describe, it } from "vitest"
import { childAnswer, parseChildFindings } from "./child-findings"

const FINDING = "src/a.ts:3 | warn | correctness | `f` drops the last row | an odd count | round up | -"

describe("childAnswer", () => {
	it.each([
		["", "an empty answer"],
		["I'll start by reading the diffs. Let me check two remaining regions.", "narration alone"],
	])("is none for a child that never answered: %j (%s)", (output) => {
		assert.isTrue(Option.isNone(childAnswer(output, ["src/a.ts"])))
	})

	it("keeps an explicit NO FINDINGS after narration", () => {
		assert.isTrue(Option.isSome(childAnswer("I'll read all four files.NO FINDINGS", ["src/a.ts"])))
	})

	it("reads a finding glued to an earlier turn's narration", () => {
		const glued = `I'll read the changed files.${FINDING}`
		assert.lengthOf(parseChildFindings(glued), 0)
		const answer = Option.getOrElse(childAnswer(glued, ["src/a.ts"]), () => "")
		assert.deepEqual(
			Arr.map(parseChildFindings(answer), ({ path, line }) => [path, line]),
			[["src/a.ts", 3]],
		)
	})

	it("does not cut a longer path that ends in a group file's path", () => {
		const longer = `lib/${FINDING}`
		assert.deepEqual(childAnswer(longer, ["src/a.ts", "lib/src/a.ts"]), Option.some(longer))
	})
})
