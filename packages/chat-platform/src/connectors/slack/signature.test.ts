/**
 * The check everything else in this connector stands on.
 *
 * The expected digest is computed HERE, from Slack's documented base string, rather than imported
 * from the module under test — so a bug in how the subject builds that string cannot also produce
 * the fixture that proves it right.
 */
import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"

import { verifySlackSignature } from "./signature"
import { String as Str } from "effect"

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5"

/** Slack's own documented example body. */
const BODY =
	"token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&api_app_id=A0F7YS25R&event=%7B%22type%22%3A%22app_mention%22%7D"

const NOW = 1_700_000_000_000

const seconds = (now: number) => String(Math.floor(now / 1000))

const sign = (timestamp: string, body: string, secret = SECRET) =>
	`v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`, "utf8").digest("hex")}`

const verify = (overrides: Partial<Parameters<typeof verifySlackSignature>[0]> = {}) =>
	verifySlackSignature({
		signature: sign(seconds(NOW), BODY),
		timestamp: seconds(NOW),
		body: BODY,
		signingSecret: SECRET,
		now: NOW,
		...overrides,
	})

describe("slack request signatures", () => {
	it("accepts a request signed with this app's secret", () => {
		expect(verify()).toEqual({ _tag: "ok" })
	})

	it("rejects a valid signature from a different app", () => {
		const timestamp = seconds(NOW)
		expect(verify({ signature: sign(timestamp, BODY, "another-apps-secret") })).toEqual({
			_tag: "rejected",
			reason: "signature mismatch",
		})
	})

	it("refuses a signature of the wrong shape before comparing anything", () => {
		// A constant-time compare throws on unequal lengths, so a short value must never reach it.
		expect(verify({ signature: "v0=deadbeef" })).toEqual({
			_tag: "rejected",
			reason: "malformed signature",
		})
		expect(verify({ signature: `v1=${Str.repeat(64)("a")}` })).toEqual({
			_tag: "rejected",
			reason: "malformed signature",
		})
	})

	it("refuses a request that carries no signature or no timestamp at all", () => {
		expect(verify({ signature: undefined })).toEqual({ _tag: "rejected", reason: "missing signature" })
		expect(verify({ timestamp: undefined })).toEqual({ _tag: "rejected", reason: "missing timestamp" })
	})
})
