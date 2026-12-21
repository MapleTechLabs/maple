import { Array as Arr, Option } from "effect"
import { expect, test } from "vitest"
import { parseMarkdown } from "./markdown-parse"

const tags = (source: string) =>
	Option.map(parseMarkdown(source), (document) => Arr.map(document.blocks, (block) => block._tag))

test("parseMarkdown", () => {
	// reads headings, lists, tables, code and quotes as their blocks
	const source = "# T\n\n- a\n- b\n\n| x |\n|---|\n| 1 |\n\n```ts\nx\n```\n\n> q\n\n---"
	expect
		.soft(tags(source))
		.toEqual(Option.some(["Heading", "List", "Table", "CodeBlock", "Blockquote", "ThematicBreak"]))

	// rejects a link or image with an executable or protocol-relative scheme, even with spaces smuggled in
	for (const source of [
		"[x](javascript:alert(1))",
		"[x](<java script:alert(1)>)",
		"[x](vbscript:msgbox(1))",
		"[x](//evil.example/phish)",
		"![i](data:image/png)",
	]) {
		expect.soft(parseMarkdown(source)).toEqual(Option.none())
	}
	expect.soft(Option.isSome(parseMarkdown("[x](/relative) [y](mailto:a@b.co)"))).toBe(true)
})
