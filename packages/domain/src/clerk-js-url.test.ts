import { describe, expect, it } from "vitest"
import { CLERK_JS_VERSION, clerkJsUrl } from "./clerk-js-url"

describe("clerkJsUrl", () => {
	it("loads the pinned build from the Frontend API the publishable key names", () => {
		const key = `pk_live_${btoa("clerk.maple.test$")}`
		expect(clerkJsUrl(key)).toBe(
			`https://clerk.maple.test/npm/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`,
		)
	})

	it("loads a production satellite's copy from the satellite's own Frontend API", () => {
		const key = `pk_live_${btoa("clerk.maple.test$")}`
		expect(clerkJsUrl(key, "other.test")).toBe(
			`https://clerk.other.test/npm/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`,
		)
	})

	it("keeps a development instance's satellite on the instance's Frontend API", () => {
		const key = `pk_test_${btoa("maple-dev.clerk.accounts.dev$")}`
		expect(clerkJsUrl(key, "other.test")).toBe(
			`https://maple-dev.clerk.accounts.dev/npm/@clerk/clerk-js@${CLERK_JS_VERSION}/dist/clerk.browser.js`,
		)
	})
})
