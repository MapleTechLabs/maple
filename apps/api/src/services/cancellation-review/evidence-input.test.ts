import { expect, it } from "vitest"
import { redactText } from "./evidence-input"
import { String as Str } from "effect"

it("redactText", () => {
	// takes out addresses, links and long tokens
	expect
		.soft(
			redactText(
				" mail ada@acme.test, see https://acme.test/x?k=1 key abcdefghijklmnopqrstuvwxyz12 ",
				200,
			),
		)
		.toBe("mail [email], see [url] key [token]")

	// drops a word the length cut split, so half an address never gets through unscrubbed
	// Cut at 20 characters: the address starts at 18 and would survive as "ad".
	const text = redactText(`${Str.repeat(3)("word ")}xyz ada@acme.test and more text`, 10)
	expect.soft(text).not.toContain("ad")
	expect.soft(text).toBe("word word ")
})
