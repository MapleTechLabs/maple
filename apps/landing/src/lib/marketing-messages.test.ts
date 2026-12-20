import { describe, expect, it } from "vitest"
import en from "../../messages/en.json"
import ja from "../../messages/ja.json"
import ko from "../../messages/ko.json"

const placeholders = (message: string) => [...message.matchAll(/\{[\w]+\}/g)].map((match) => match[0]).sort()

describe("marketing translations", () => {
	for (const [locale, messages] of Object.entries({ ja, ko })) {
		it(`provides every English message with matching placeholders in ${locale}`, () => {
			expect(Object.keys(messages).sort()).toEqual(Object.keys(en).sort())
			for (const key of Object.keys(en) as Array<keyof typeof en>) {
				expect(placeholders(messages[key]), key).toEqual(placeholders(en[key]))
			}
		})
	}
})
