import { expect, it } from "vitest"
import { mintUnsubscribeToken, unsubscribeLinks, verifyUnsubscribeToken } from "./unsubscribe-token"
import { String as Str } from "effect"

const SECRET = "test-secret"
const SUB_ID = "4b7c1c2e-8f0a-4d7e-9b51-1f2a3b4c5d6e"

it("unsubscribe tokens", () => {
	// round-trips kind and subscription id
	const token = mintUnsubscribeToken(SECRET, "web-analytics", SUB_ID)
	expect.soft(verifyUnsubscribeToken(SECRET, token)).toEqual({
		kind: "web-analytics",
		subscriptionId: SUB_ID,
	})

	// rejects a token signed with another secret
	expect
		.soft(verifyUnsubscribeToken("other", mintUnsubscribeToken(SECRET, "digest", SUB_ID)))
		.toBeUndefined()

	// rejects a token whose kind or id was swapped
	const [, id, sig] = Str.split(".")(mintUnsubscribeToken(SECRET, "digest", SUB_ID))
	expect.soft(verifyUnsubscribeToken(SECRET, `web-analytics.${id}.${sig}`)).toBeUndefined()
	expect
		.soft(verifyUnsubscribeToken(SECRET, `digest.00000000-0000-4000-8000-000000000000.${sig}`))
		.toBeUndefined()

	// rejects malformed tokens
	for (const token of ["", "digest", `digest.${SUB_ID}`, `bogus.${SUB_ID}.abc`, `digest.${SUB_ID}.abc.d`]) {
		expect.soft(verifyUnsubscribeToken(SECRET, token)).toBeUndefined()
	}

	// builds a confirm page link and RFC 8058 one-click headers
	const links = unsubscribeLinks(
		{ secret: SECRET, appBaseUrl: "https://app.test", apiBaseUrl: "https://api.test" },
		"digest",
		SUB_ID,
	)
	expect.soft(links.pageUrl).toMatch(/^https:\/\/app\.test\/unsubscribe\?token=digest\./)
	expect
		.soft(links.headers["List-Unsubscribe"])
		.toMatch(/^<https:\/\/api\.test\/api\/email\/unsubscribe\?token=digest\..+>$/)
	expect.soft(links.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click")
})
