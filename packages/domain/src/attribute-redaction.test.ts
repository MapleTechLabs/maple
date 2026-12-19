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

it("redactionSegments", () => {
	// keeps a value with no marker as one text segment
	expect.soft(redactionSegments("GET")).toEqual([{ _tag: "Text", text: "GET" }])
	expect.soft(redactionSegments("")).toEqual([{ _tag: "Text", text: "" }])

	// reads every spelling a sender uses for a hidden value
	for (const marker of ["[REDACTED]", "[redacted]", "REDACTED", "<redacted>", "%5BREDACTED%5D"])
		expect.soft(wholeRedaction(marker)).toEqual(Option.some({ kind: null }))

	// reads a typed marker percent-encoded whole
	expect.soft(wholeRedaction("%5BREDACTED%3Aemail%5D")).toEqual(Option.some({ kind: "email" }))
	expect
		.soft(wholeRedaction("%5BREDACTED%3Acredit%20card%5D"))
		.toEqual(Option.some({ kind: "credit card" }))
	expect.soft(redactionSegments("/a/%5BREDACTED%3Aid%5D/b")).toEqual([
		{ _tag: "Text", text: "/a/" },
		{ _tag: "Redacted", kind: "id" },
		{ _tag: "Text", text: "/b" },
	])

	// keeps the kind Maple's ingest detectors name
	expect.soft(wholeRedaction("[REDACTED:email]")).toEqual(Option.some({ kind: "email" }))
	expect.soft(wholeRedaction("[REDACTED:credit_card]")).toEqual(Option.some({ kind: "credit_card" }))

	// splits a URL around the parts that were hidden
	expect.soft(redactionSegments("https://api.github.com/[REDACTED]?q=[REDACTED]")).toEqual([
		{ _tag: "Text", text: "https://api.github.com/" },
		{ _tag: "Redacted", kind: null },
		{ _tag: "Text", text: "?q=" },
		{ _tag: "Redacted", kind: null },
	])

	// reads a kind with spaces, and leaves identifiers that only contain the word alone
	expect.soft(wholeRedaction("[REDACTED:credit card]")).toEqual(Option.some({ kind: "credit card" }))
	expect.soft(hasRedaction("FOO-REDACTED")).toBe(false)
	expect.soft(hasRedaction("config.REDACTED")).toBe(false)
	expect.soft(hasRedaction("ÜREDACTED")).toBe(false)

	// writes hidden parts as a template variable
	expect
		.soft(redactedAsTemplate("api.x.com/users/%5BREDACTED%5D/repos"))
		.toBe("api.x.com/users/{redacted}/repos")

	// leaves the word in a sentence alone
	expect.soft(hasRedaction("the token was redacted upstream")).toBe(false)
	expect.soft(hasRedaction("UNREDACTED_VALUE")).toBe(false)
	expect.soft(hasRedaction("contact [REDACTED:email] for help")).toBe(true)
	expect.soft(wholeRedaction("contact [REDACTED:email] for help")).toEqual(Option.none())
})

it("readRedactedKeys", () => {
	// reads the keys as the gateway stores an array attribute, or as one comma-separated string
	expect
		.soft(readRedactedKeys({ "maple.redacted.keys": '["url.path","url.query"]' }))
		.toEqual(["url.path", "url.query"])
	expect
		.soft(readRedactedKeys({ "maple.redacted.keys": "url.path, url.query,,url.path" }))
		.toEqual(["url.path", "url.query"])

	// keeps only the strings of a JSON array, and never splits one on its commas
	expect.soft(readRedactedKeys({ "maple.redacted.keys": '["a", 1, "b"]' })).toEqual(["a", "b"])
	expect.soft(readRedactedKeys({ "maple.redacted.keys": '["a", 1' })).toEqual([])

	// is empty when nothing was removed
	expect.soft(readRedactedKeys({})).toEqual([])
	expect.soft(readRedactedKeys({ "maple.redacted.keys": " " })).toEqual([])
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

it("isUrlPathRedacted", () => {
	// says so when the path attribute was removed or the URL's path holds a marker
	expect
		.soft(
			isUrlPathRedacted({
				"url.full": "https://api.github.com",
				"maple.redacted.keys": '["url.path"]',
			}),
		)
		.toBe(true)
	expect.soft(isUrlPathRedacted({ "url.full": "https://api.github.com/[REDACTED]" })).toBe(true)
	expect.soft(isUrlPathRedacted({ "http.target": "/[REDACTED]?q=1" })).toBe(true)

	// does not when only the query or the credentials were hidden
	expect
		.soft(isUrlPathRedacted({ "url.full": "https://api.github.com/search/issues?q=REDACTED" }))
		.toBe(false)
	expect
		.soft(isUrlPathRedacted({ "url.full": "https://REDACTED:REDACTED@api.github.com/search" }))
		.toBe(false)
	expect.soft(isUrlPathRedacted({ "url.full": "https://api.github.com/search" })).toBe(false)
	// A removed duplicate does not hide a path another attribute still shows, nor does a partly hidden one.
	expect
		.soft(
			isUrlPathRedacted({
				"url.full": "https://h.com/orders/42",
				"maple.redacted.keys": '["url.path"]',
			}),
		)
		.toBe(false)
	expect.soft(isUrlPathRedacted({ "url.full": "https://api.x.com/users/[REDACTED]/repos" })).toBe(false)
})
