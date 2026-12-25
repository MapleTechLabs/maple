/**
 * The dialect conversion, which is where a turn either reads like an answer or reads like its own
 * source code.
 *
 * The cases that matter most are the ones where the two markdowns DISAGREE — `*x*` is italic in
 * one and bold in the other — and the ones where mrkdwn simply has no equivalent.
 */
import { describe, expect, it } from "vitest"
import { toMrkdwn } from "./mrkdwn"
import { Array as Arr } from "effect"

it("what mrkdwn does not have", () => {
	// does not let emphasis inside a heading close the heading early
	// mrkdwn has no nested bold: the inner markers would end the heading's own `*…*` and leave
	// the rest of the line reading as source.
	expect.soft(toMrkdwn("## A *heading* with **bold**")).toBe("*A _heading_ with bold*")
	expect
		.soft(toMrkdwn("## [link](https://maple.dev) in a heading"))
		.toBe("*<https://maple.dev|link> in a heading*")

	// fences a table so its columns still line up
	const table = Arr.join(["| service | p99 |", "| --- | --- |", "| checkout | 2.1s |", "", "after"], "\n")
	expect
		.soft(toMrkdwn(table))
		.toBe(
			Arr.join(
				["```", "| service | p99 |", "| --- | --- |", "| checkout | 2.1s |", "```", "", "after"],
				"\n",
			),
		)
})

describe("code", () => {
	it("closes a block the model never closed", () => {
		expect(toMrkdwn("```\nSELECT 1")).toBe("```\nSELECT 1\n```")
		// inside a list the fence is indented
		expect(toMrkdwn("- run\n  ```sql\n  SELECT **1**\n  ```\n- done")).toBe(
			"•  run\n```\n  SELECT **1**\n```\n•  done",
		)
		// a fence with a language is text inside a block, not its end
		expect(toMrkdwn("```\n```sql\n**x**\n```\n**y**")).toBe("```\n```sql\n**x**\n```\n*y*")
	})
})
