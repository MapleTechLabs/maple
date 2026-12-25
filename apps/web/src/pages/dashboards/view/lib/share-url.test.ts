import { describe, expect, test } from "vitest"
import { embedUrl, type ShareLinkRange, shareUrl } from "./share"
import { Record as Rec, Schema } from "effect"
import { variableValuesFromSearch } from "../../../../route/dashboard-controls"
import { tanstackSearch } from "../../../../route/tanstack-search"

const LA = "America/Los_Angeles"
const ORIGIN = "https://app.maple.dev"
const relative = (value: string): ShareLinkRange["range"] => ({ type: "relative", value })
const paramsOf = (url: string) => Rec.fromEntries(new URL(url).searchParams)

describe("share links", () => {
	test("a wall-clock range pins the creator's zone", () => {
		for (const value of ["today", "1w", "7d", "1mo", "3mo"] as const) {
			const link = { range: relative(value), timeZone: LA }
			expect
				.soft(paramsOf(shareUrl(ORIGIN, "tok", link)), String(value))
				.toEqual({ range: value, tz: LA })
			expect
				.soft(paramsOf(embedUrl(ORIGIN, "tok", link)), String(value))
				.toEqual({ embed: "true", range: value, tz: LA })
		}
	})

	test("the board link carries the picked variable values; an embed leaves them to its options", () => {
		const link = { range: null, timeZone: LA, variables: { env: "staging", service: "a&b" } }
		expect(paramsOf(shareUrl(ORIGIN, "tok", link))).toEqual({
			tz: LA,
			"var-env": "staging",
			"var-service": "a&b",
		})
		expect(paramsOf(embedUrl(ORIGIN, "tok", link))).toEqual({ embed: "true", tz: LA })
	})

	test("a value that reads as JSON reaches the recipient as it was picked", () => {
		const decode = Schema.decodeSync(tanstackSearch(Schema.Record(Schema.String, Schema.Unknown)))
		const variables = { a: "null", b: '["x"]', c: '"quoted"', d: "8080", e: "staging" }
		const { search } = decode(paramsOf(shareUrl(ORIGIN, "tok", { range: null, timeZone: LA, variables })))
		expect(variableValuesFromSearch(search)).toEqual(variables)
	})
})
