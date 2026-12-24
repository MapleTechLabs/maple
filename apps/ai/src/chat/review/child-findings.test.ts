import { PrReviewFinding } from "@maple/domain/http"
import { Array as Arr, Option, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import { childAnswer, parseChildFindings, unaccountedFindings } from "./child-findings"

const FINDING = "src/a.ts:3 | warn | correctness | `f` drops the last row | an odd count | round up | -"

describe("childAnswer", () => {
	it.each([
		["", "an empty answer"],
		["I'll start by reading the diffs. Let me check two remaining regions.", "narration alone"],
		["I'll inspect src/a.ts:3 | next read pending", "narration that cites a line"],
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

	it.each([
		["src/a.ts", "lib/src/a.ts"],
		["a.ts", "ba.ts"],
	])("does not cut %s out of the longer path %s", (short, long) => {
		const finding = Str.replace("src/a.ts", long)(FINDING)
		for (const paths of [[short, long], [long, short], [short]])
			assert.deepEqual(childAnswer(finding, paths), Option.some(finding))
	})

	it("reads a finding that cites a line range", () => {
		assert.deepEqual(
			Arr.map(parseChildFindings(Str.replace(":3", ":3-7")(FINDING)), ({ path, line }) => [path, line]),
			[["src/a.ts", 3]],
		)
	})

	it("reads every finding of a joined answer, past a pipe in the narration", () => {
		const second = Str.replace("src/a.ts:3", "src/b.ts:9")(FINDING)
		const answer = childAnswer(`Checked a | b.${FINDING} ${second}`, ["src/a.ts", "src/b.ts"])
		assert.deepEqual(
			Arr.map(parseChildFindings(Option.getOrElse(answer, () => "")), ({ path, line }) => [path, line]),
			[
				["src/a.ts", 3],
				["src/b.ts", 9],
			],
		)
	})

	it("does not cut a finding where one of its cells ends on another group file", () => {
		const citing = Str.replace("an odd count", "an odd count, see src/b.ts:9")(FINDING)
		const answer = Option.getOrElse(childAnswer(citing, ["src/a.ts", "src/b.ts"]), () => "")
		assert.deepEqual(parseChildFindings(answer), parseChildFindings(citing))
		assert.lengthOf(parseChildFindings(answer), 1)
	})

	it("counts a finding on a path with a space as an answer", () => {
		const finding = Str.replace("src/a.ts", "src/my file.ts")(FINDING)
		assert.deepEqual(childAnswer(finding, ["src/my file.ts"]), Option.some(finding))
	})

	it("takes the closing words in any case, and only as the close", () => {
		assert.isTrue(Option.isSome(childAnswer("No findings.", ["src/a.ts"])))
		assert.isTrue(Option.isNone(childAnswer("NO FINDINGS so far, two files to go", ["src/a.ts"])))
	})
})

describe("unaccountedFindings", () => {
	const reported = (line: number, severity: string, category = "correctness") => ({
		path: "src/a.ts",
		line,
		severity,
		category,
		title: `${category} on ${line}`,
		body: "It breaks.",
	})
	const filed = (
		line: number,
		severity: "critical" | "warn" | "info",
		category: "correctness" | "security",
	) =>
		new PrReviewFinding({
			path: "src/a.ts",
			line,
			severity,
			category,
			title: "Filed",
			body: "It breaks.",
		})
	const lines = (input: Partial<Parameters<typeof unaccountedFindings>[0]>) => {
		const left = unaccountedFindings({ hunted: [], children: [], filed: [], dismissed: [], ...input })
		return {
			hunted: Arr.map(left.hunted, ({ line }) => line),
			children: Arr.map(left.children, ({ line }) => line),
		}
	}

	it("owes a hunted warning the pass filed only as a note, or only near a finding of another kind", () => {
		const hunted = [reported(10, "critical")]
		assert.deepEqual(lines({ hunted, filed: [filed(10, "info", "correctness")] }).hunted, [10])
		assert.deepEqual(lines({ hunted, filed: [filed(11, "warn", "security")] }).hunted, [10])
		assert.deepEqual(lines({ hunted, filed: [filed(11, "warn", "correctness")] }).hunted, [])
	})

	it("spends a dismissal once across what was hunted and what a child reported", () => {
		const dismissed = [{ path: "src/a.ts", line: 10, reason: "src/a.ts:12 handles it" }]
		assert.deepEqual(
			lines({
				hunted: [reported(10, "warn")],
				children: [reported(11, "warn", "security")],
				dismissed,
			}),
			{ hunted: [], children: [11] },
		)
	})

	it("lets one hunted finding stand for one child's repeat, and a note for none", () => {
		const children = [reported(10, "warn"), reported(12, "warn")]
		assert.deepEqual(lines({ hunted: [reported(10, "warn")], children }).children, [12])
		assert.deepEqual(lines({ hunted: [reported(10, "info")], children }).children, [10, 12])
	})

	it("knows a child's repeat of a hunted finding the pass already filed", () => {
		assert.deepEqual(
			lines({
				hunted: [reported(10, "warn")],
				children: [reported(11, "warn")],
				filed: [filed(10, "warn", "correctness")],
			}),
			{ hunted: [], children: [] },
		)
	})

	it("drops a child's repeat of a hunted finding, not another defect beside it", () => {
		const hunted = [reported(10, "warn")]
		assert.deepEqual(
			lines({ hunted, children: [reported(11, "warn"), reported(12, "warn", "security")] }),
			{ hunted: [10], children: [12] },
		)
	})
})
