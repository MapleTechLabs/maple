import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Layer, String as Str } from "effect"
import { expect, test } from "vitest"
import { MarkdownNote } from "./MarkdownNote"

const htmlOf = (...lines: ReadonlyArray<string>) =>
	componentHtml(MarkdownNote, { content: Arr.join(lines, "\n") }, Layer.empty)

test("text typed under a list stays under it", async () => {
	const html = await htmlOf("Steps:", "- first", "- second", "", "Then call the owner")
	expect(html).toMatch(/Steps:.*first.*second.*<\/ul>.*Then call the owner/s)
})

test("text typed right under a list ends it, and an indented line stays in its item", async () => {
	expect(await htmlOf("- first", "- second", "Then call the owner")).toMatch(
		/second<\/li><\/ul><p[^>]*>Then call the owner/,
	)
	expect(await htmlOf("1. drain", "2. restart", "**Done**", "- log it")).toMatch(
		/restart<\/li><\/ol><p[^>]*><strong>Done<\/strong><\/p><ul/,
	)
	expect(await htmlOf("- first", "  and more", "- second")).toMatch(/first\s+and more<\/li>/)
})

test("a list under a heading starts at any number, and text under it still ends it", async () => {
	expect(await htmlOf("# Steps", "2. drain", "Done")).toMatch(/drain<\/li><\/ol><p[^>]*>Done/)
})

test("a list in a code block, or a number that starts a wrapped line, is left as typed", async () => {
	expect(await htmlOf("```yaml", "- a", "b: 1", "```")).toMatch(
		/>- a<\/span><\/span><span[^>]*><span[^>]*>b: 1</,
	)
	expect(await htmlOf("Shipped in", "2019. It was", "slow")).toMatch(
		/Shipped in\s+2019\. It was\s+slow<\/p>/,
	)
})

test("a numbered list continues from the number typed", async () => {
	const html = await htmlOf("1. drain", "", "2. restart", "- check the logs", "3. undrain")
	expect(Arr.map([...Str.matchAll(/start="(\d+)"/g)(html)], (match) => match[1])).toEqual(["1", "3"])
})

test("relative, anchor and phone links are links", async () => {
	const html = await htmlOf("[runbook](./db.md) [top](#top) [ops](tel:+15555550100)")
	expect(Arr.map([...Str.matchAll(/href="([^"]+)"/g)(html)], (match) => match[1])).toEqual([
		"./db.md",
		"#top",
		"tel:+15555550100",
	])
})

test("code inside bold text is code", async () => {
	expect(await htmlOf("**restart `db-1` now**")).toMatch(
		/<strong>restart <code[^>]*>db-1<\/code> now<\/strong>/,
	)
})

test("a script link is never a link", async () => {
	const html = await htmlOf("[click](javascript:alert(1)) and [data](data:text/html,x)")
	expect(html).not.toContain("<a")
	expect(html).toContain("click")
})

test("a block the parser does not know stays as typed, and the rest keeps its formatting", async () => {
	const html = await htmlOf(
		"# Deploys",
		"",
		"- [ ] drain",
		"- [x] restart",
		"",
		"<b>raw</b> [bad](javascript:x)",
		"",
		"**done**",
	)
	expect(html).toMatch(/font-semibold[^>]*>Deploys/)
	expect(html).toMatch(/- \[ \] drain<br[^>]*>- \[x\] restart/)
	expect(html).toContain("&lt;b&gt;raw&lt;/b&gt;")
	expect(html).not.toContain("<a")
	expect(html).toContain("<strong>done</strong>")
})
