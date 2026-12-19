import { describe, expect, test } from "vitest"
import { embedUrl, type ShareLinkRange, shareUrl } from "./share"
import { Record as Rec } from "effect"

const LA = "America/Los_Angeles"
const ORIGIN = "https://app.maple.dev"
const relative = (value: string): ShareLinkRange["range"] => ({ type: "relative", value })
const paramsOf = (url: string) => Rec.fromEntries(new URL(url).searchParams)

describe("share links", () => {
	test.each(["today", "1w", "7d", "1mo", "3mo"])(
		"a wall-clock range %s pins the creator's zone",
		(value) => {
			const link = { range: relative(value), timeZone: LA }
			expect(paramsOf(shareUrl(ORIGIN, "tok", link))).toEqual({ range: value, tz: LA })
			expect(paramsOf(embedUrl(ORIGIN, "tok", link))).toEqual({ embed: "true", range: value, tz: LA })
		},
	)
})
