import { describe, expect, it } from "vitest"
import { Option, Result, Schema } from "effect"
import { organizationFeatureFlagsFrom } from "./organization-feature-flags"
import { organizationHomeRegion } from "./organization-regions"
import {
	MAPLE_PRODUCT_ID,
	ProductId,
	organizationCreationMetadata,
	organizationProductOf,
	parseProducts,
	productOfOrigin,
	productOfPlan,
	productOfRedirect,
	publicProductOf,
} from "./product"

const acme = Schema.decodeSync(ProductId)("acme")
const ACME = {
	id: "acme",
	name: "Acme",
	appUrl: "https://app.acme.test/",
	emailFromName: "Acme",
	planIds: ["acme_team"],
}

const products = Result.getOrThrow(parseProducts(JSON.stringify([ACME])))

describe("parseProducts", () => {
	it("reads an absent or blank setting as no products besides Maple", () => {
		expect(parseProducts(undefined)).toEqual(Result.succeed([]))
		expect(parseProducts("  ")).toEqual(Result.succeed([]))
	})

	it("reads a configured product", () => {
		expect(products).toEqual([ACME])
	})

	it("refuses bad JSON, a maple entry, repeated ids and a non-http app URL", () => {
		for (const raw of [
			"not json",
			JSON.stringify([{ ...ACME, id: "maple" }]),
			JSON.stringify([ACME, ACME]),
			JSON.stringify([{ ...ACME, appUrl: "javascript:alert(1)" }]),
			JSON.stringify([{ ...ACME, id: "Acme Corp" }]),
		]) {
			expect(Result.isFailure(parseProducts(raw)), raw).toBe(true)
		}
	})

	it("trusts only an https app URL with nothing but a path, plain http only on this machine", () => {
		for (const appUrl of [
			"http://app.acme.test",
			"https://user:pass@app.acme.test",
			"https://app.acme.test/?next=x",
			"https://app.acme.test/#x",
		]) {
			expect(Result.isFailure(parseProducts(JSON.stringify([{ ...ACME, appUrl }]))), appUrl).toBe(true)
		}
		for (const appUrl of [
			"http://localhost:3481",
			"http://acme.localhost",
			"https://app.acme.test/dash",
		]) {
			expect(Result.isSuccess(parseProducts(JSON.stringify([{ ...ACME, appUrl }]))), appUrl).toBe(true)
		}
	})

	it("refuses two products on one app origin or one plan sold under two", () => {
		const other = { ...ACME, id: "other", appUrl: "https://app.other.test", planIds: ["other_team"] }
		expect(
			Result.isFailure(
				parseProducts(JSON.stringify([ACME, { ...other, appUrl: "https://app.acme.test/x" }])),
			),
		).toBe(true)
		expect(
			Result.isFailure(parseProducts(JSON.stringify([ACME, { ...other, planIds: ["acme_team"] }]))),
		).toBe(true)
		expect(Result.isSuccess(parseProducts(JSON.stringify([ACME, other])))).toBe(true)
	})

	it("refuses an empty query or fragment, and returns the app URL it checked", () => {
		for (const appUrl of ["https://app.acme.test/?", "https://app.acme.test/#"]) {
			expect(Result.isFailure(parseProducts(JSON.stringify([{ ...ACME, appUrl }]))), appUrl).toBe(true)
		}
		const parsed = parseProducts(JSON.stringify([{ ...ACME, appUrl: " https://app.acme.test/ " }]))
		expect(Result.map(parsed, (list) => list[0]?.appUrl)).toEqual(
			Result.succeed("https://app.acme.test/"),
		)
	})

	it("keeps Maple's name and app origin for Maple", () => {
		expect(Result.isFailure(parseProducts(JSON.stringify([{ ...ACME, name: " maple " }])))).toBe(true)
		expect(
			Result.isFailure(
				parseProducts(
					JSON.stringify([{ ...ACME, appUrl: "https://app.maple.test/acme" }]),
					"https://app.maple.test",
				),
			),
		).toBe(true)
		expect(Result.isSuccess(parseProducts(JSON.stringify([ACME]), "https://app.maple.test"))).toBe(true)
	})

	it("refuses a name that would break a mail header", () => {
		for (const name of ['Acme "Inc"', "Acme <x>", "Acme\r\nBcc: x"]) {
			expect(
				Result.isFailure(parseProducts(JSON.stringify([{ ...ACME, emailFromName: name }]))),
				name,
			).toBe(true)
		}
		expect(
			Result.isSuccess(parseProducts(JSON.stringify([{ ...ACME, emailFromName: "Acme, Inc." }]))),
		).toBe(true)
	})
})

describe("productOfOrigin", () => {
	it("matches the exact app origin only", () => {
		expect(Option.map(productOfOrigin(products, "https://app.acme.test"), (p) => p.id)).toEqual(
			Option.some(acme),
		)
		for (const origin of [
			undefined,
			"null",
			"https://app.maple.dev",
			"https://app.acme.test.evil.com",
			"http://app.acme.test",
			"https://app.acme.test:8443",
			"https://evil.app.acme.test",
		]) {
			expect(Option.isNone(productOfOrigin(products, origin)), String(origin)).toBe(true)
		}
	})
})

describe("productOfPlan", () => {
	it("names the product that sells a plan, and Maple for every other plan", () => {
		expect(productOfPlan(products, "acme_team")).toBe(acme)
		expect(productOfPlan(products, "startup")).toBe(MAPLE_PRODUCT_ID)
		expect(productOfPlan([], "acme_team")).toBe(MAPLE_PRODUCT_ID)
	})
})

describe("an organization's product", () => {
	it("an org made in a product's app records the product beside its region", () => {
		const metadata = organizationCreationMetadata("eu", acme)
		expect(metadata).toEqual({ regions: ["eu"], product: "acme" })
		expect(organizationProductOf(metadata)).toBe(acme)
		expect(organizationHomeRegion(metadata)).toBe("eu")
	})

	it("a Maple org writes no product, so it reads as Maple like every older org", () => {
		const metadata = organizationCreationMetadata("us", MAPLE_PRODUCT_ID)
		expect(metadata).toEqual({ regions: ["us"] })
		expect(organizationProductOf(metadata)).toBe(MAPLE_PRODUCT_ID)
	})

	it("untrusted metadata with no product or an invalid one is Maple", () => {
		for (const metadata of [null, "acme", {}, { product: "Acme" }, { product: 1 }]) {
			expect(organizationProductOf(metadata)).toBe(MAPLE_PRODUCT_ID)
		}
	})

	it("a product turns no rollout on", () => {
		expect(organizationFeatureFlagsFrom({ product: "acme" }).securityPosture).toBe(false)
	})
})

describe("publicProductOf", () => {
	it("keeps the id, name, app URL and mark, never the plans or the email sender", () => {
		const [acmeConfig] = Result.getOrThrow(
			parseProducts(JSON.stringify([{ ...ACME, emailMarkUrl: "https://cdn.acme.test/mark.png" }])),
		)
		expect(
			Option.getOrUndefined(Option.map(Option.fromUndefinedOr(acmeConfig), publicProductOf)),
		).toEqual({
			id: "acme",
			name: "Acme",
			appUrl: "https://app.acme.test/",
			markUrl: "https://cdn.acme.test/mark.png",
		})
	})
})

describe("productOfRedirect", () => {
	const find = (raw: string | null) => Option.map(productOfRedirect(products, raw), (product) => product.id)

	it("finds the product whose app origin a redirect URL is on exactly", () => {
		expect(find("https://app.acme.test/traces?x=1")).toEqual(Option.some(acme))
		expect(find("https://app.acme.test")).toEqual(Option.some(acme))
	})

	it("refuses a look-alike host, another port or scheme, credentials, and a relative path", () => {
		for (const raw of [
			"https://app.acme.test.evil.test/",
			"https://evil.test/?next=https://app.acme.test/",
			"https://app.acme.test:8443/",
			"http://app.acme.test/",
			"https://user@app.acme.test/",
			"/traces",
			"javascript:alert(1)",
			null,
		]) {
			expect(find(raw)).toEqual(Option.none())
		}
	})
})
