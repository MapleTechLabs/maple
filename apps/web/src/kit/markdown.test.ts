import { Effect } from "effect"
import { describe, expect, test } from "vitest"
import { parseMarkdownTextsWith } from "./markdown"

describe("the shared markdown parse", () => {
	test("a parser chunk that fails to load leaves every text plain instead of failing", async () => {
		const staleChunk = () =>
			Promise.reject(
				new TypeError("Failed to fetch dynamically imported module: /assets/public-old.js"),
			)
		const parsed = await Effect.runPromise(parseMarkdownTextsWith(staleChunk)(["**one**", "two"]))
		expect(parsed).toEqual([
			{ text: "**one**", document: null },
			{ text: "two", document: null },
		])
	})
})
