import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { parseMarkdown } from "./markdown-parse"

const tags = (source: string) =>
	Option.map(parseMarkdown(source), (document) => Arr.map(document.blocks, (block) => block._tag))

describe("parseMarkdown", () => {
	test("reads headings, lists, tables, code and quotes as their blocks", () => {
		const source = "# T\n\n- a\n- b\n\n| x |\n|---|\n| 1 |\n\n```ts\nx\n```\n\n> q\n\n---"
		expect(tags(source)).toEqual(
			Option.some(["Heading", "List", "Table", "CodeBlock", "Blockquote", "ThematicBreak"]),
		)
	})

	test("rejects a link or image with an executable scheme, even with spaces smuggled in", () => {
		for (const source of [
			"[x](javascript:alert(1))",
			"[x](<java script:alert(1)>)",
			"![i](data:image/png)",
		]) {
			expect(parseMarkdown(source)).toEqual(Option.none())
		}
		expect(Option.isSome(parseMarkdown("[x](/relative) [y](mailto:a@b.co)"))).toBe(true)
	})
})
