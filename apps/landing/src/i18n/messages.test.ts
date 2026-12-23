import { Array as Arr, String as Str } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import en from "../../messages/en.json"
import ja from "../../messages/ja.json"
import ko from "../../messages/ko.json"
import { renderMessages } from "./generate"
import { getLocale, readRenderedLocaleFrom } from "./locale"
import * as generated from "./messages.js"

afterEach(() => readRenderedLocaleFrom(() => undefined))

describe("generated messages", () => {
	// Each placeholder is filled with its own `{name}`, so the output has to equal the catalog text.
	const echo = {
		a: "{a}",
		ahead: "{ahead}",
		amount: "{amount}",
		b: "{b}",
		block: "{block}",
		cmd: "{cmd}",
		count: "{count}",
		date: "{date}",
		days: "{days}",
		duration: "{duration}",
		email: "{email}",
		feature: "{feature}",
		included: "{included}",
		name: "{name}",
		price: "{price}",
		rate: "{rate}",
		retention: "{retention}",
		storage: "{storage}",
		total: "{total}",
		trial: "{trial}",
	}

	for (const [locale, catalog] of [
		["en", en],
		["ja", ja],
		["ko", ko],
	] as const) {
		it(`returns every ${locale} message as written`, () => {
			readRenderedLocaleFrom(() => locale)
			const texts = Object.entries(generated).map(([key, message]) => [key, message(echo)])
			expect(Object.fromEntries(texts)).toEqual(catalog)
		})
	}

	it("falls back to English outside a render", () => {
		expect(getLocale()).toBe("en")
	})

	it("types the placeholders and keeps a comment terminator inside the doc comment", () => {
		const text = "{count} of {total} */"
		const { dts } = renderMessages({ en: { a: text }, ja: { a: text }, ko: { a: text } })
		expect(Str.split("\n")(dts)).toEqual([
			"/** {count} of {total} *\\/ */",
			"export declare const a: (i: { count: string | number; total: string | number }) => string",
			"",
		])
	})

	it("refuses a missing translation and a renamed placeholder", () => {
		expect(() => renderMessages({ en: { a: "x" }, ja: {}, ko: { a: "x" } })).toThrow('ja.json has no "a"')
		expect(() => renderMessages({ en: { a: "{n}" }, ja: { a: "{n}" }, ko: { a: "{m}" } })).toThrow(
			"other placeholders",
		)
	})

	it("exports one function per message", () => {
		expect(Arr.length(Object.keys(generated))).toBe(Object.keys(en).length)
	})
})
