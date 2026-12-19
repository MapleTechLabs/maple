import { describe, expect, it } from "vitest"
import { pipe, Array as Arr, String as Str } from "effect"
import {
	codePointAt,
	codeUnitAt,
	escapeHtml,
	indexOfFrom,
	matchAllIndexed,
	replaceWith,
	truncate,
} from "./index"

it("replaceWith", () => {
	// passes capture groups and replaces every match of a global regex
	expect
		.soft(
			pipe(
				"max_age_seconds",
				replaceWith(/_([a-z])/g, (_, c = "") => Str.toUpperCase(c)),
			),
		)
		.toBe("maxAgeSeconds")

	// replaces only the first match without the global flag
	expect.soft(replaceWith("a-a-a", "-", () => "+")).toBe("a+a-a")

	// gives an unmatched optional group as undefined, not the offset
	const seen: Array<unknown> = []
	replaceWith("x1 y", /([a-z])(\d)?/g, (match, letter, digit) => {
		seen.push([match, letter, digit])
		return match
	})
	expect.soft(seen).toEqual([
		["x1", "x", "1"],
		["y", "y", undefined],
	])

	// drops the named-groups object a native replacer receives
	expect
		.soft(
			replaceWith(
				"k=v",
				/(?<key>\w)=(?<value>\w)/,
				(_, key, value, ...rest) => `${value}=${key}${rest.length}`,
			),
		)
		.toBe("v=k0")
})

it("position reads", () => {
	// indexOfFrom searches from the given offset
	expect.soft(indexOfFrom("abcabc", "a", 1)).toBe(3)
	expect.soft(pipe("abc", indexOfFrom("a", 1))).toBe(-1)

	// codeUnitAt and codePointAt read numbers without an Option
	expect.soft(codeUnitAt("A", 0)).toBe(65)
	expect.soft(Number.isNaN(codeUnitAt("A", 3))).toBe(true)
	expect.soft(codePointAt("😀", 0)).toBe(0x1f600)
	expect.soft(codePointAt("", 0)).toBe(0)

	// matchAllIndexed returns each match with its index
	expect.soft(Arr.map(matchAllIndexed("a1b22", /\d+/g), (m) => [m[0], m.index])).toEqual([
		["1", 1],
		["22", 3],
	])
})

describe("escapeHtml", () => {
	it("escapes markup and both quote styles, ampersands first", () => {
		expect(escapeHtml(`<a href="x" title='y'>&amp;</a>`)).toBe(
			"&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;",
		)
	})
})

it("truncate", () => {
	// returns text that already fits untouched
	expect.soft(truncate("hello", 5)).toBe("hello")

	// cuts longer text to exactly max characters, ending in an ellipsis
	expect.soft(truncate("hello world", 5)).toBe("hell…")
})
