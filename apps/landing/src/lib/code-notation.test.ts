import { createSatteriMarkdownProcessor } from "@astrojs/markdown-satteri"
import { expect, it } from "vitest"
import { diffNotation } from "./code-notation.mjs"

const render = async (code: string) => {
	const processor = await createSatteriMarkdownProcessor({
		syntaxHighlight: "shiki",
		shikiConfig: { transformers: [diffNotation()] },
	})
	return (await processor.render(`\`\`\`ts\n${code}\n\`\`\``)).code
}

it("marks added and removed lines and drops the marker, keeping an earlier comment", async () => {
	const html = await render("a() // [!code --]\nb() // why // [!code ++]\nc()")
	expect(html).not.toContain("[!code")
	expect(html).toContain("// why")
	expect(html.match(/class="line[^"]*"/g)).toEqual([
		'class="line diff remove"',
		'class="line diff add"',
		'class="line"',
	])
	expect(html).toContain("has-diff")
})

it("leaves a marker inside a string alone", async () => {
	expect(await render('const s = "// [!code ++]"')).not.toContain("diff")
})
