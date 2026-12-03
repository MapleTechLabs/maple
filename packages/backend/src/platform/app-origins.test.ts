import { describe, expect, it } from "vitest"
import { Option } from "effect"
import {
	appBaseUrlOf,
	brandOfRequestOrigin,
	callbackDashboardBaseUrl,
	isSafesightAppOrigin,
	rebaseAppUrl,
	SAFESIGHT_OAUTH_STATE_PREFIX,
	type AppOriginsConfig,
} from "./app-origins"

const prd: AppOriginsConfig = {
	MAPLE_APP_BASE_URL: "https://app.maple.dev",
	MAPLE_SAFESIGHT_APP_BASE_URL: Option.some("https://app.safesight.dev/"),
	MAPLE_ENVIRONMENT: "production",
}
const preview: AppOriginsConfig = {
	MAPLE_APP_BASE_URL: "https://app-pr-12.maple.dev",
	MAPLE_SAFESIGHT_APP_BASE_URL: Option.none(),
	MAPLE_ENVIRONMENT: "pr-12",
}
const dev: AppOriginsConfig = {
	MAPLE_APP_BASE_URL: "https://web.localhost",
	MAPLE_SAFESIGHT_APP_BASE_URL: Option.none(),
	MAPLE_ENVIRONMENT: "development",
}

describe("isSafesightAppOrigin", () => {
	it("accepts the configured Safesight app and a preview's own Safesight host", () => {
		expect(isSafesightAppOrigin("https://app.safesight.dev", prd)).toBe(true)
		expect(isSafesightAppOrigin("https://app-pr-12.safesight.dev", preview)).toBe(true)
	})

	it("rejects lookalikes, other schemes and ports, other previews, and the Maple app", () => {
		for (const origin of [
			"https://app.safesight.dev.evil.com",
			"https://evil-app.safesight.dev",
			"http://app.safesight.dev",
			"https://app.safesight.dev:8443",
			"https://app.maple.dev",
			"not a url",
		]) {
			expect(isSafesightAppOrigin(origin, prd)).toBe(false)
		}
		expect(isSafesightAppOrigin("https://app-pr-13.safesight.dev", preview)).toBe(false)
		expect(isSafesightAppOrigin("https://app-pr-12.safesight.dev", prd)).toBe(false)
		expect(isSafesightAppOrigin("https://app.safesight.dev", dev)).toBe(false)
	})
})

describe("appBaseUrlOf", () => {
	it("sends a Safesight org to the Safesight app, and falls back to Maple where there is none", () => {
		expect(appBaseUrlOf(prd, "safesight")).toBe("https://app.safesight.dev")
		expect(appBaseUrlOf(prd, "maple")).toBe("https://app.maple.dev")
		expect(appBaseUrlOf(dev, "safesight")).toBe("https://web.localhost")
	})
})

describe("callbackDashboardBaseUrl", () => {
	it("returns a marked state's flow to Safesight and every other one to Maple", () => {
		expect(callbackDashboardBaseUrl(prd, `${SAFESIGHT_OAUTH_STATE_PREFIX}abc`)).toBe(
			"https://app.safesight.dev",
		)
		expect(callbackDashboardBaseUrl(prd, "abc")).toBe("https://app.maple.dev")
		expect(callbackDashboardBaseUrl(prd, null)).toBe("https://app.maple.dev")
		// A marker on a deploy without Safesight still lands on the deploy's own dashboard.
		expect(callbackDashboardBaseUrl(dev, `${SAFESIGHT_OAUTH_STATE_PREFIX}abc`)).toBe(
			"https://web.localhost",
		)
	})
})

describe("rebaseAppUrl", () => {
	it("moves a Maple link onto the org's dashboard, keeping path, query and fragment", () => {
		const maple = "https://app.maple.dev"
		const safesight = "https://app.safesight.dev"
		expect(rebaseAppUrl(`${maple}/alerts/incidents/i-1?x=1#top`, maple, safesight)).toBe(
			`${safesight}/alerts/incidents/i-1?x=1#top`,
		)
		expect(rebaseAppUrl(maple, `${maple}/`, safesight)).toBe(safesight)
	})

	it("leaves other hosts and lookalike prefixes alone", () => {
		const maple = "https://app.maple.dev"
		for (const url of [
			"https://app.maple.dev.evil.com/x",
			"https://app.maple.devx/y",
			"https://other.dev/z",
		]) {
			expect(rebaseAppUrl(url, maple, "https://app.safesight.dev")).toBe(url)
		}
	})
})

describe("brandOfRequestOrigin", () => {
	it("makes a Safesight org only for a request from the exact Safesight app origin", () => {
		expect(brandOfRequestOrigin("https://app.safesight.dev", prd)).toBe("safesight")
		for (const origin of [
			undefined,
			"https://app.maple.dev",
			"https://app.safesight.dev.evil.com",
			"null",
		]) {
			expect(brandOfRequestOrigin(origin, prd)).toBe("maple")
		}
		expect(brandOfRequestOrigin("https://app.safesight.dev", dev)).toBe("maple")
	})
})
