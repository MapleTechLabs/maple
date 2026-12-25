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

	// rejects a link or image with an executable or protocol-relative scheme, even with spaces or backslashes smuggled in
	for (const source of [
		"[x](javascript:alert(1))",
		"[x](<java script:alert(1)>)",
		"[x](vbscript:msgbox(1))",
		"[x](//evil.example/phish)",
		"[x](/\\evil.example/phish)",
		"[x](\\\\evil.example/phish)",
		"[x](\\\\/evil.example/phish)",
		"![i](data:image/png)",
	]) {
		expect.soft(parseMarkdown(source)).toEqual(Option.none())
	}
	expect.soft(Option.isSome(parseMarkdown("[x](/relative) [y](mailto:a@b.co)"))).toBe(true)

	// prose mode keeps colons in timestamps and quoted code fences verbatim without directive parsing
	const quotedJson = parseMarkdown('> ```json\n> {"timeout":30}\n> ```\n\nChecked at 14:03 UTC.', {
		directives: false,
	})
	expect.soft(Option.isSome(quotedJson)).toBe(true)
	if (Option.isSome(quotedJson)) {
		const quote = quotedJson.value.blocks[0]
		expect.soft(quote?._tag).toBe("Blockquote")
		if (quote?._tag === "Blockquote") {
			expect.soft(quote.blocks[0]).toMatchObject({ _tag: "CodeBlock", value: '{"timeout":30}' })
		}
	}
})

test("a tag that reads as a link with an unknown scheme stays as text", () => {
	const source = "**Slow** <<maple:trace:abc123>> here\n\n- a"
	const document = parseMarkdown(source, { directives: false })
	expect(Option.map(document, ({ blocks }) => Arr.map(blocks, (block) => block._tag))).toEqual(
		Option.some(["Paragraph", "List"]),
	)
	expect(Option.map(document, ({ blocks }) => blocks[0])).toMatchObject(
		Option.some({
			content: [
				{ _tag: "Strong" },
				{ _tag: "Text", value: " <" },
				{ _tag: "Text", value: "<maple:trace:abc123>" },
				{ _tag: "Text", value: "> here" },
			],
		}),
	)
})
