import { effectUiHtml } from "@maple/views/testing/render"
import { Array as Arr, String as Str } from "effect"
import { expect, test } from "vitest"
import { renderMarkdown } from "./markdown"

const htmlOf = (...lines: ReadonlyArray<string>) =>
	effectUiHtml((h) => h.div(renderMarkdown(h, Arr.join(lines, "\n"))))

test("text typed under a list stays under it", async () => {
	const html = await htmlOf("Steps:", "- first", "- second", "Then call the owner")
	expect(html).toMatch(/Steps:.*first.*second.*Then call the owner/s)
})

test("a numbered list continues from the number typed", async () => {
	const html = await htmlOf("1. drain", "", "2. restart", "- check the logs", "3. undrain")
	expect(Arr.map([...Str.matchAll(/start="(\d+)"/g)(html)], (match) => match[1])).toEqual(["1", "2", "3"])
})
