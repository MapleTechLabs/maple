import { describe, expect, it } from "vitest"
import { MAPLE_PRODUCT_ID, ProductId, type Products } from "@maple/domain/product"
import { Schema } from "effect"
import {
	type AppOriginsConfig,
	appBaseUrlOf,
	callbackDashboardBaseUrl,
	isProductAppOrigin,
	oauthStatePrefixOf,
	productOfRequestOrigin,
	rebaseAppUrl,
} from "./app-origins"

const acme = Schema.decodeSync(ProductId)("acme")
const products: Products = [
	{
		id: acme,
		name: "Acme",
		appUrl: "https://app.acme.test/",
		emailFromName: "Acme",
		planIds: ["acme_team"],
	},
]
const config: AppOriginsConfig = { MAPLE_APP_BASE_URL: "https://app.maple.test", products }
const mapleOnly: AppOriginsConfig = { MAPLE_APP_BASE_URL: "https://app.maple.test", products: [] }

describe("isProductAppOrigin", () => {
	it("accepts a configured product's exact app origin", () => {
		expect(isProductAppOrigin("https://app.acme.test", config)).toBe(true)
	})

	it("rejects lookalikes, other schemes and ports, the Maple app, and a deploy without products", () => {
		for (const origin of [
			"https://app.acme.test.evil.com",
			"https://evil-app.acme.test",
			"http://app.acme.test",
			"https://app.acme.test:8443",
			"https://app.maple.test",
			"not a url",
		]) {
			expect(isProductAppOrigin(origin, config), origin).toBe(false)
		}
		expect(isProductAppOrigin("https://app.acme.test", mapleOnly)).toBe(false)
	})
})

describe("productOfRequestOrigin", () => {
	it("names a product only for a request from its exact app origin", () => {
		expect(productOfRequestOrigin("https://app.acme.test", config)).toBe(acme)
		for (const origin of [
			undefined,
			"https://app.maple.test",
			"https://app.acme.test.evil.com",
			"null",
		]) {
			expect(productOfRequestOrigin(origin, config)).toBe(MAPLE_PRODUCT_ID)
		}
	})
})

describe("appBaseUrlOf", () => {
	it("sends a product's org to its app, and anything unknown to Maple", () => {
		expect(appBaseUrlOf(config, acme)).toBe("https://app.acme.test")
		expect(appBaseUrlOf(config, MAPLE_PRODUCT_ID)).toBe("https://app.maple.test")
		expect(appBaseUrlOf(mapleOnly, acme)).toBe("https://app.maple.test")
	})
})

describe("callbackDashboardBaseUrl", () => {
	it("returns a marked state's flow to its product and every other one to Maple", () => {
		expect(callbackDashboardBaseUrl(config, `${oauthStatePrefixOf(acme)}abc`)).toBe(
			"https://app.acme.test",
		)
		expect(callbackDashboardBaseUrl(config, "abc")).toBe("https://app.maple.test")
		expect(callbackDashboardBaseUrl(config, null)).toBe("https://app.maple.test")
		expect(callbackDashboardBaseUrl(config, "other.abc")).toBe("https://app.maple.test")
		expect(callbackDashboardBaseUrl(mapleOnly, `${oauthStatePrefixOf(acme)}abc`)).toBe(
			"https://app.maple.test",
		)
	})
})

describe("rebaseAppUrl", () => {
	it("moves a Maple link onto the org's dashboard, keeping path, query and fragment", () => {
		const maple = "https://app.maple.test"
		const target = "https://app.acme.test"
		expect(rebaseAppUrl(`${maple}/alerts/incidents/i-1?x=1#top`, maple, target)).toBe(
			`${target}/alerts/incidents/i-1?x=1#top`,
		)
		expect(rebaseAppUrl(maple, `${maple}/`, target)).toBe(target)
	})

	it("leaves other hosts and lookalike prefixes alone", () => {
		for (const url of [
			"https://app.maple.test.evil.com/x",
			"https://app.maple.testx/y",
			"https://other.dev/z",
		]) {
			expect(rebaseAppUrl(url, "https://app.maple.test", "https://app.acme.test")).toBe(url)
		}
	})
})
