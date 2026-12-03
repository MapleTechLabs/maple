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
