import { Array as Arr, Number as Num, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { parseUpdateBody, renderUpdateBody } from "./markdown"

it("renderUpdateBody", () => {
	// escapes raw HTML and leaves a link to an unsafe address as text
	expect
		.soft(renderUpdateBody('[click](javascript:alert(1)) <script>alert(1)</script> & "quotes"'))
		.toBe(
			"<p>[click](javascript:alert(1)) &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;</p>",
		)

	// escapes a line longer than any update body without parsing it for marks
	const line = Str.repeat(5_000)("**b** <i> ")
	expect.soft(renderUpdateBody(line)).toBe(`<p>${Str.repeat(5_000)("**b** &lt;i&gt; ")}</p>`)
	// A short line beside it is still parsed.
	expect.soft(renderUpdateBody(`**b**\n${line}`)).toContain("<p><strong>b</strong><br>**b** &lt;i&gt; ")
})

describe("renderUpdateBody cost", () => {
	it("renders a body of 100,000 one-character lines, as one paragraph, many paragraphs or a list", () => {
		const count = 100_000
		const inputs = [
			Str.repeat(count)("a\n"),
			Str.repeat(count)("a\n\n"),
			Str.repeat(count)("- a\n"),
			`- a\n${Str.repeat(count)(" b\n")}`,
		]
		// Measure the four renders together. Building the expected HTML and
		// comparing megabyte strings are outside the renderer's time budget.
		const start = performance.now()
		const rendered = Arr.map(inputs, (body) => renderUpdateBody(body))
		const elapsed = performance.now() - start
		expect(rendered).toEqual([
			`<p>${Str.repeat(Num.decrement(count))("a<br>")}a</p>`,
			Str.repeat(count)("<p>a</p>"),
			`<ul>${Str.repeat(count)("<li>a</li>")}</ul>`,
			`<ul><li>a${Str.repeat(count)(" b")}</li></ul>`,
		])
		expect(elapsed).toBeLessThan(2_000)
	})
})

it("parseUpdateBody keeps a paragraph's lines apart and its links safe", () => {
	expect(parseUpdateBody("**Fixed** in\n[v2](https://example.com/v2)\n\n- [x](ftp://a.b)")).toEqual([
		{
			kind: "p",
			lines: [
				[
					{ _tag: "Strong", children: [{ _tag: "Text", text: "Fixed" }] },
					{ _tag: "Text", text: " in" },
				],
				[{ _tag: "Link", href: "https://example.com/v2", label: "v2" }],
			],
		},
		{ kind: "ul", lines: [[{ _tag: "Text", text: "[x](ftp://a.b)" }]] },
	])
})
