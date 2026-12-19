import { expect, it } from "vitest"
import { CatalogPlan } from "@maple/domain/http"
import { ProductId, type Products } from "@maple/domain/product"
import { Array as Arr, Schema } from "effect"
import { withPlanProducts } from "./billing-public.http"

const acme = Schema.decodeSync(ProductId)("acme")
const products: Products = [
	{
		id: acme,
		name: "Acme",
		appUrl: "https://app.acme.test",
		emailFromName: "Acme",
		planIds: ["acme_team"],
	},
]
const plan = (id: string) => new CatalogPlan({ id, name: id, items: [] })

it("withPlanProducts", () => {
	{
		// tags a product's plan with the product and leaves Maple's plans untagged
		const tagged = withPlanProducts([plan("startup"), plan("acme_team")], products)
		expect.soft(Arr.map(tagged, (p) => [p.id, p.product])).toEqual([
			["startup", undefined],
			["acme_team", acme],
		])
		expect.soft(Arr.map(tagged, (p) => "product" in p)).toEqual([false, true])
	}
	{
		// tags nothing on a deploy that serves only Maple
		const tagged = withPlanProducts([plan("acme_team")], [])
		expect.soft(tagged[0]?.product).toBeUndefined()
	}
})
