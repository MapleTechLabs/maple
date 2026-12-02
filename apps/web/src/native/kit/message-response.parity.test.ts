// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parseMarkdown } from "@foldkit/markdown/vite"
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { messageResponse } from "../../page/kit/message-response"
import { MessageResponse } from "./MessageResponse"

const RICH = Arr.join(
	[
		"# Title",
		"Some *emphasis*, **strong**, ~~gone~~ and `code`.  ",
		'A [link](https://example.com "tip") and [**![alt](https://i.example/x.png)**](https://example.com/d).',
		"![](https://i.example/y.png)",
		"## Second\n### Third\n#### Fourth\n##### Fifth\n###### Sixth",
		"- one\n- two\n  - nested\n\n  more",
		"3. three\n4. four",
		"> quoted\n> lines",
		"---",
		"| a | b | c |\n|:--|:-:|--:|\n| 1 | **2** | `3` |",
		"```ts\nconst x = 1\n\nconsole.log(x)\n```",
		"```\nplain\n```",
	],
	"\n\n",
)

const actions = {
	onCopy: (code: string) => ({ copy: code }),
	onDownload: (code: string, language: string) => ({ download: code, language }),
}

// Foldkit's action glyph also carried `size="14"`, an attribute no SVG reads and Effect UI's SVG
// vocabulary lacks: the port drops it.
const withoutGlyphSize = (html: string) => Str.replaceAll(' size="14"', "")(html)

const same = async (
	foldkit: Parameters<typeof foldkitHtml>[0],
	effectUi: Parameters<typeof effectUiHtml>[0],
): Promise<string | null> => {
	const [want, got] = await Promise.all([foldkitHtml(foldkit), effectUiHtml(effectUi)])
	return firstDifference(withoutGlyphSize(want), got)
}

describe("message response parity", () => {
	const document = parseMarkdown(RICH)

	it("draws every markdown node as Streamdown does", async () => {
		expect(
			await same(
				(h) => messageResponse(h, document, RICH, "text-sm"),
				(h) => MessageResponse(h, document, RICH, "text-sm"),
			),
		).toBeNull()
	})

	it("draws the code actions, and the check once a block was copied", async () => {
		const cases = [{ ...actions }, { ...actions, copiedCode: "const x = 1\n\nconsole.log(x)" }]
		const differences = await Promise.all(
			Arr.map(cases, (codeActions) =>
				same(
					(h) => messageResponse(h, document, RICH, undefined, codeActions),
					(h) => MessageResponse(h, document, RICH, undefined, codeActions),
				),
			),
		)
		expect(differences).toEqual([null, null])
	})

	it("draws an unparsed text as its paragraphs", async () => {
		const text = "first line\nfolds in\n\n\nsecond paragraph"
		expect(
			await same(
				(h) => messageResponse(h, null, text),
				(h) => MessageResponse(h, null, text),
			),
		).toBeNull()
	})
})
