import { describe, expect, it } from "vitest"

import { cutMarkdown } from "./split"
import { Array as Arr, String as Str } from "effect"

describe("cutMarkdown", () => {
	it("a language-tagged fence inside a block is its text, not its end", () => {
		const fenced = Arr.join(["```md", "```sql", "select 1", "```", "after the block"], "\n")
		const chunks = cutMarkdown(fenced, 26)

		// The cut falls on the closing fence itself, so the block closes here and again there.
		expect(chunks).toEqual(["```md\n```sql\nselect 1\n```", "```md\n```\nafter the block"])
	})

	it("closes a fence it has to cut through, and reopens it", () => {
		const fenced = Arr.join(["```ts", "const a = 1", "const b = 2", "const c = 3", "```"], "\n")
		const chunks = cutMarkdown(fenced, 30)

		expect(chunks.length).toBeGreaterThan(1)
		// Unclosed fences render the rest of a message as code on every platform that has them.
		for (const chunk of chunks) expect(countFences(chunk) % 2).toBe(0)
		expect(Str.startsWith("```ts")(Arr.getUnsafe(chunks, 1))).toBe(true)
	})

	/**
	 * The budget is the whole point, and the ways past it are all about fences: the closing ``` a cut
	 * has to append, and the opener it has to repeat at the top of the next chunk. Asserting the
	 * length on adversarial inputs is what catches those; asserting parity alone does not.
	 */
	it("keeps every chunk inside the budget", () => {
		for (const [_name, markdown, maxChars] of [
			// A fence whose payload shares the opener's line: the opener is longer than a whole message.
			["fenced payload on the opening line", `\`\`\`json ${Str.repeat(400)("z")}`, 100],
			[
				"a fence longer than several messages",
				Arr.join(["```", Str.repeat(300)("a"), "```"], "\n"),
				40,
			],
			["one line longer than a message", Str.repeat(500)("x"), 64],
			[
				"prose around a long fence",
				Arr.join(
					[
						"intro",
						"```ts",
						...Array.from({ length: 30 }, (_, i) => `const v${i} = ${i}`),
						"```",
						"outro",
					],
					"\n",
				),
				80,
			],
		] as const) {
			const chunks = cutMarkdown(markdown, maxChars)
			expect.soft(chunks.length, String(_name)).toBeGreaterThan(0)
			for (const chunk of chunks) {
				expect.soft(chunk.length, String(_name)).toBeLessThanOrEqual(maxChars)
				expect.soft(countFences(chunk) % 2, String(_name)).toBe(0)
			}
		}
	})
})

const countFences = (text: string): number =>
	Arr.filter(Str.split("\n")(text), (line) => Str.startsWith("```")(Str.trimStart(line))).length
