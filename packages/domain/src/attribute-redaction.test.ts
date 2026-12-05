import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	hasRedaction,
	redactedAsTemplate,
	isUrlPathRedacted,
	readRedactedKeys,
	removedKeysOf,
	redactionSegments,
	wholeRedaction,
} from "./attribute-redaction"

describe("redactionSegments", () => {
	it("keeps a value with no marker as one text segment", () => {
		expect(redactionSegments("GET")).toEqual([{ _tag: "Text", text: "GET" }])
		expect(redactionSegments("")).toEqual([{ _tag: "Text", text: "" }])
	})

	it("reads every spelling a sender uses for a hidden value", () => {
		for (const marker of ["[REDACTED]", "[redacted]", "REDACTED", "<redacted>", "%5BREDACTED%5D"])
			expect(wholeRedaction(marker)).toEqual(Option.some({ kind: null }))
	})

	it("reads a typed marker percent-encoded whole", () => {
		expect(wholeRedaction("%5BREDACTED%3Aemail%5D")).toEqual(Option.some({ kind: "email" }))
		expect(wholeRedaction("%5BREDACTED%3Acredit%20card%5D")).toEqual(Option.some({ kind: "credit card" }))
		expect(redactionSegments("/a/%5BREDACTED%3Aid%5D/b")).toEqual([
			{ _tag: "Text", text: "/a/" },
			{ _tag: "Redacted", kind: "id" },
			{ _tag: "Text", text: "/b" },
		])
	})

	it("keeps the kind Maple's ingest detectors name", () => {
		expect(wholeRedaction("[REDACTED:email]")).toEqual(Option.some({ kind: "email" }))
		expect(wholeRedaction("[REDACTED:credit_card]")).toEqual(Option.some({ kind: "credit_card" }))
	})

	it("splits a URL around the parts that were hidden", () => {
		expect(redactionSegments("https://api.github.com/[REDACTED]?q=[REDACTED]")).toEqual([
			{ _tag: "Text", text: "https://api.github.com/" },
			{ _tag: "Redacted", kind: null },
			{ _tag: "Text", text: "?q=" },
			{ _tag: "Redacted", kind: null },
		])
	})

	it("reads a kind with spaces, and leaves identifiers that only contain the word alone", () => {
		expect(wholeRedaction("[REDACTED:credit card]")).toEqual(Option.some({ kind: "credit card" }))
		expect(hasRedaction("FOO-REDACTED")).toBe(false)
		expect(hasRedaction("config.REDACTED")).toBe(false)
		expect(hasRedaction("ÜREDACTED")).toBe(false)
	})

	it("writes hidden parts as a template variable", () => {
		expect(redactedAsTemplate("api.x.com/users/%5BREDACTED%5D/repos")).toBe(
			"api.x.com/users/{redacted}/repos",
		)
	})

	it("leaves the word in a sentence alone", () => {
		expect(hasRedaction("the token was redacted upstream")).toBe(false)
		expect(hasRedaction("UNREDACTED_VALUE")).toBe(false)
		expect(hasRedaction("contact [REDACTED:email] for help")).toBe(true)
		expect(wholeRedaction("contact [REDACTED:email] for help")).toEqual(Option.none())
	})
})

describe("readRedactedKeys", () => {
	it("reads the keys as the gateway stores an array attribute, or as one comma-separated string", () => {
		expect(readRedactedKeys({ "maple.redacted.keys": '["url.path","url.query"]' })).toEqual([
			"url.path",
			"url.query",
		])
		expect(readRedactedKeys({ "maple.redacted.keys": "url.path, url.query,,url.path" })).toEqual([
			"url.path",
			"url.query",
		])
	})

	it("keeps only the strings of a JSON array, and never splits one on its commas", () => {
		expect(readRedactedKeys({ "maple.redacted.keys": '["a", 1, "b"]' })).toEqual(["a", "b"])
		expect(readRedactedKeys({ "maple.redacted.keys": '["a", 1' })).toEqual([])
	})

	it("is empty when nothing was removed", () => {
		expect(readRedactedKeys({})).toEqual([])
		expect(readRedactedKeys({ "maple.redacted.keys": " " })).toEqual([])
	})
})

describe("removedKeysOf", () => {
	it("counts a key a projected map filled with a blank as removed, and one with a value as sent", () => {
		expect(
			removedKeysOf({
				"maple.redacted.keys": '["url.path","url.query"]',
				"url.path": "",
				"url.query": "q=1",
			}),
		).toEqual(["url.path"])
	})
})

describe("isUrlPathRedacted", () => {
	it("says so when the path attribute was removed or the URL's path holds a marker", () => {
		expect(
			isUrlPathRedacted({
				"url.full": "https://api.github.com",
				"maple.redacted.keys": '["url.path"]',
			}),
		).toBe(true)
		expect(isUrlPathRedacted({ "url.full": "https://api.github.com/[REDACTED]" })).toBe(true)
		expect(isUrlPathRedacted({ "http.target": "/[REDACTED]?q=1" })).toBe(true)
	})

	it("does not when only the query or the credentials were hidden", () => {
		expect(isUrlPathRedacted({ "url.full": "https://api.github.com/search/issues?q=REDACTED" })).toBe(
			false,
		)
		expect(isUrlPathRedacted({ "url.full": "https://REDACTED:REDACTED@api.github.com/search" })).toBe(
			false,
		)
		expect(isUrlPathRedacted({ "url.full": "https://api.github.com/search" })).toBe(false)
		// A removed duplicate does not hide a path another attribute still shows, nor does a partly hidden one.
		expect(
			isUrlPathRedacted({
				"url.full": "https://h.com/orders/42",
				"maple.redacted.keys": '["url.path"]',
			}),
		).toBe(false)
		expect(isUrlPathRedacted({ "url.full": "https://api.x.com/users/[REDACTED]/repos" })).toBe(false)
	})
})
