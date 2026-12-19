import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { renderUpdateBody } from "./markdown"

describe("renderUpdateBody", () => {
	it("escapes raw HTML and leaves a link to an unsafe address as text", () => {
		expect(renderUpdateBody('[click](javascript:alert(1)) <script>alert(1)</script> & "quotes"')).toBe(
			"<p>[click](javascript:alert(1)) &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;</p>",
		)
	})

	it("escapes a line longer than any update body without parsing it for marks", () => {
		const line = Str.repeat(5_000)("**b** <i> ")
		expect(renderUpdateBody(line)).toBe(`<p>${Str.repeat(5_000)("**b** &lt;i&gt; ")}</p>`)
		// A short line beside it is still parsed.
		expect(renderUpdateBody(`**b**\n${line}`)).toContain("<p><strong>b</strong><br>**b** &lt;i&gt; ")
	})
})

describe("renderUpdateBody cost", () => {
	it("renders a body of 100,000 one-character lines, as one paragraph, many paragraphs or a list", () => {
		const count = 100_000
		const start = performance.now()
		expect(renderUpdateBody(Str.repeat(count)("a\n"))).toBe(
			`<p>${Arr.join(
				Arr.makeBy(count, () => "a"),
				"<br>",
			)}</p>`,
		)
		expect(renderUpdateBody(Str.repeat(count)("a\n\n"))).toBe(Str.repeat(count)("<p>a</p>"))
		expect(renderUpdateBody(Str.repeat(count)("- a\n"))).toBe(
			`<ul>${Str.repeat(count)("<li>a</li>")}</ul>`,
		)
		expect(renderUpdateBody(`- a\n${Str.repeat(count)(" b\n")}`)).toBe(
			`<ul><li>a${Str.repeat(count)(" b")}</li></ul>`,
		)
		expect(performance.now() - start).toBeLessThan(2_000)
	})
})
