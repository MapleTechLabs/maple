import { describe, expect, it } from "vitest"
import { Schema, String as Str } from "effect"
import { AlertRuleId, OrgId } from "@maple/primitives"
import { generateShareToken, hashShareToken, shareTokenSuffix } from "./credential-tokens"
import {
	alertChartId,
	alertSeriesChartId,
	chatChartId,
	shareOgId,
	verifyAlertChartId,
	verifyAlertSeriesChartId,
	verifyChatChartId,
	verifyShareOgId,
} from "./signed-ids"

const KEY = "test-share-hmac-key"
const SHARE_ID = "dshare_0f2b6a8e-6c1b-4f2a-9f6e-1d2c3b4a5e6f"

describe("hashShareToken", () => {
	it("is deterministic and keyed", () => {
		const token = generateShareToken()

		expect(hashShareToken(token, KEY)).toBe(hashShareToken(token, KEY))
		expect(hashShareToken(token, "other-key")).not.toBe(hashShareToken(token, KEY))
	})
})

describe("shareTokenSuffix", () => {
	it("keeps the last six characters", () => {
		expect(shareTokenSuffix("mshare_abcdefghij")).toBe("efghij")
	})
})

it("shareOgId", () => {
	// rejects a tampered id, a tampered signature, and a foreign key
	const ogId = shareOgId(SHARE_ID, KEY)
	const [encodedId, signature] = Str.split(".")(ogId) as [string, string]
	const otherId = Buffer.from("dshare_someone-elses-share", "utf8").toString("base64url")

	expect.soft(verifyShareOgId(`${otherId}.${signature}`, KEY)).toBeUndefined()
	expect.soft(verifyShareOgId(`${encodedId}.${Str.slice(0, -1)(signature)}x`, KEY)).toBeUndefined()
	expect.soft(verifyShareOgId(ogId, "another-key")).toBeUndefined()

	// rejects malformed input rather than throwing
	expect.soft(verifyShareOgId("", KEY)).toBeUndefined()
	expect.soft(verifyShareOgId("no-separator", KEY)).toBeUndefined()
	expect.soft(verifyShareOgId(".signature-only", KEY)).toBeUndefined()
	// A short signature must not reach `timingSafeEqual`, which throws on a
	// length mismatch.
	expect.soft(verifyShareOgId(`${Buffer.from(SHARE_ID).toString("base64url")}.short`, KEY)).toBeUndefined()
})

// Decoded, not cast: `AlertRuleId` is a UUID brand, so a placeholder like
// "rule_1" is not merely untyped here — it is not a valid id at all.
const ORG_ID = Schema.decodeSync(OrgId)("org_3Aui9f2b6a8e")
const RULE_ID = Schema.decodeSync(AlertRuleId)("1f2b6a8e-6c1b-4f2a-9f6e-1d2c3b4a5e6f")

const claims = {
	orgId: ORG_ID,
	ruleId: RULE_ID,
	groupKey: "checkout-api",
	fromMs: Date.UTC(2026, 7, 18, 13, 0),
	toMs: Date.UTC(2026, 7, 18, 14, 0),
	title: "Error Rate · checkout-api",
	unit: "percent",
	threshold: 2,
	breachSide: "above",
} as const

/** What `claims` looks like coming back out — ids undecoded, by design. */
const verified = {
	rawOrgId: ORG_ID as string,
	rawRuleId: RULE_ID as string,
	groupKey: claims.groupKey,
	fromMs: claims.fromMs,
	toMs: claims.toMs,
	title: claims.title,
	unit: claims.unit,
	threshold: claims.threshold,
	breachSide: claims.breachSide,
}

/**
 * Re-signs nothing: it swaps one claim inside an id and keeps the original
 * signature, which is exactly the forgery verification must refuse.
 */
const tamperClaim = (id: string, index: number, value: unknown): string => {
	// SAFETY: both minters emit exactly `<payload>.<signature>`.
	const [encoded, signature] = Str.split(".")(id) as [string, string]
	// SAFETY: the payload is the array the encoder just wrote.
	const claims = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown[]
	claims[index] = value
	return `${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}.${signature}`
}

const chatClaims = {
	orgId: ORG_ID,
	sessionId: `${ORG_ID}:tab-8f21`,
	messageId: "01JB8QK0Q9R5W0C4V8ZD2M6X7T",
	chartIndex: 1,
}

const verifiedChat = {
	rawOrgId: ORG_ID as string,
	rawSessionId: chatClaims.sessionId,
	rawMessageId: chatClaims.messageId,
	chartIndex: chatClaims.chartIndex,
}

/**
 * The two signed chart ids, which differ in their payload and in nothing else
 * that matters here: each is `<base64url claims>.<HMAC>` under its own
 * domain-separation label, and every property below is a property of that
 * construction rather than of either payload.
 */
const seriesChart = {
	title: "Database p90 latency · checkout-api",
	unit: "duration_ms" as const,
	startMs: Date.UTC(2026, 11, 23, 13, 0),
	values: [85.5, null, 1030],
	usual: 85.5,
}

const SIGNERS = [
	{
		name: "alertChartId",
		mint: (key: string) => alertChartId(claims, key),
		verify: verifyAlertChartId,
		expected: verified,
		/** A claim whose forgery is worth naming, and the position it sits at. */
		forgeries: [
			// The window is signed precisely so a holder of the URL cannot turn a
			// one-hour chart into a one-year warehouse scan.
			{ what: "a widened window", index: 3, value: 0 },
			// The threshold is signed, so a delivered alert's picture cannot be
			// re-pointed at a different line after the fact.
			{ what: "a lowered threshold", index: 7, value: 0.1 },
			{ what: "a rewritten title", index: 5, value: "Everything is fine" },
		],
	},
	{
		name: "chatChartId",
		mint: (key: string) => chatChartId(chatClaims, key),
		verify: verifyChatChartId,
		expected: verifiedChat,
		forgeries: [
			{ what: "a swapped conversation", index: 1, value: "org_other:tab-8f21" },
			{ what: "a swapped message", index: 2, value: "some-other-message" },
			{ what: "a walked chart index", index: 3, value: 4 },
		],
	},
	{
		name: "alertSeriesChartId",
		mint: (key: string) => alertSeriesChartId(seriesChart, key),
		verify: verifyAlertSeriesChartId,
		expected: seriesChart,
		forgeries: [
			{ what: "a rewritten title", index: 0, value: "Everything is fine" },
			{ what: "made-up points", index: 3, value: [1, 1, 1] },
			{ what: "a moved usual level", index: 4, value: 5000 },
		],
	},
] as const

describe.each(SIGNERS)("$name", ({ mint, verify, expected, forgeries }) => {
	it("round-trips the claims, with the ids left undecoded", () => {
		// The signature proves we minted it; it does not decode an entity id, so
		// they come back as `raw*` for the caller to parse at its boundary.
		expect.soft(verify(mint(KEY), KEY)).toEqual(expected)

		// is deterministic, so one notification keeps one image URL
		expect.soft(mint(KEY)).toBe(mint(KEY))

		// rejects an id minted under a different key
		expect.soft(verify(mint("other-key"), KEY)).toBeUndefined()
	})

	// A loop rather than `it.each`: the table is `as const`, so its rows arrive
	// as a readonly tuple and `it.each` resolves to its spread-the-tuple overload.
	it("rejects forged fields", () => {
		for (const { what, index, value } of forgeries) {
			expect.soft(verify(tamperClaim(mint(KEY), index, value), KEY), `rejects ${what}`).toBeUndefined()
		}
	})

	it("rejects malformed ids without throwing and does not accept a share OG id, and is not accepted as one", () => {
		for (const bad of ["", ".", "nodot", ".onlysig", "a.b", "!!!.???"]) {
			expect.soft(verify(bad, KEY)).toBeUndefined()
		}

		// Distinct domain-separation labels: a signature minted to render a
		// dashboard preview must not render a chart, or the reverse.
		expect.soft(verify(shareOgId("share_1", KEY), KEY)).toBeUndefined()
		expect.soft(verifyShareOgId(mint(KEY), KEY)).toBeUndefined()
	})
})

describe("the two chart ids, against each other", () => {
	it("refuses the other's signature, so one cannot be replayed as the other", () => {
		expect(verifyChatChartId(alertChartId(claims, KEY), KEY)).toBeUndefined()
		expect(verifyAlertChartId(chatChartId(chatClaims, KEY), KEY)).toBeUndefined()
	})
})

it("a full half-hour chart fits the id length the endpoint accepts", () => {
	const id = alertSeriesChartId(
		{ ...seriesChart, title: Str.repeat(80)("é"), values: Array.from({ length: 30 }, () => 0.000123) },
		KEY,
	)
	expect(id.length).toBeLessThanOrEqual(1024)
})
