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

	test("keeps a table's alignments and a link's title", () => {
		const table = Option.getOrNull(
			parseMarkdown("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |"),
		)
		expect(table?.blocks[0]).toMatchObject({ alignments: ["Left", "Center", "Right", "None"] })
		const link = Option.getOrNull(parseMarkdown('[x](https://example.com "tip")'))
		expect(link?.blocks[0]).toMatchObject({
			content: [{ _tag: "Link", url: "https://example.com", maybeTitle: Option.some("tip") }],
		})
	})

	test("rejects raw HTML, references, footnotes, task items, frontmatter and inline directives", () => {
		for (const source of [
			"<div>x</div>",
			"[a][1]\n\n[1]: https://x",
			"n[^1]\n\n[^1]: f",
			"- [ ] task",
			"---\ntitle: x\n---\nbody",
			"at :clock",
		]) {
			expect(parseMarkdown(source)).toEqual(Option.none())
		}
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
