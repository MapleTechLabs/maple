import { expect, test } from "vitest"
import { apiBaseUrl } from "../../../platform/api-base-url"
import { isCallbackOrigin } from "./connect-returns"

const OWN = "https://app.maple.dev"

test("integration callback origin", () => {
	// takes the callback from the API or from this origin through the proxy
	expect.soft(isCallbackOrigin(new URL(apiBaseUrl).origin, OWN)).toBe(true)
	expect.soft(isCallbackOrigin(OWN, OWN)).toBe(true)

	// ignores a message any other page posts
	expect.soft(isCallbackOrigin("https://evil.example", OWN)).toBe(false)
	expect.soft(isCallbackOrigin("null", OWN)).toBe(false)
})
