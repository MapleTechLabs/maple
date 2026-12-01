import { describe, expect, it } from "vitest"
import { GET as llmsTxt } from "../pages/llms.txt"
import { GET as pricingMd } from "../pages/pricing.md"
import { GET as compareMd } from "../pages/compare/[slug].md"
import { competitors } from "../lib/competitors"

type Page = readonly [path: string, body: () => Promise<string>]

const site = new URL("https://maple.dev")
const text = async (response: Response | Promise<Response>) => (await response).text()

const llmsPage: Page = ["/llms.txt", () => text(llmsTxt({ site }))]
const pricingPage: Page = ["/pricing.md", () => text(pricingMd({ site }))]
const comparePages = competitors.map((competitor): Page => [
	`/compare/${competitor.slug}.md`,
	() => text(compareMd({ site, props: { competitor } })),
])

describe("the scale claim in the agent-readable pages", () => {
	it.each([llmsPage, pricingPage, ...comparePages])(
		"%s states the production scale and links the story absolutely",
		async (_, body) => {
			const text = await body()
			expect(text).toMatch(/\*\*In production:\*\* Superwall sends Maple .+ about 18 TB/)
			expect(text).toContain("](https://maple.dev/customers/superwall)")
		},
	)
})

describe("the Enterprise offer in the agent-readable pages", () => {
	it.each([llmsPage, ...comparePages])(
		"%s lists SSO, SCIM and Bring Your Own Cloud and links pricing absolutely",
		async (_, body) => {
			const text = await body()
			expect(text).toMatch(
				/\*\*Enterprise:\*\* .+SSO \(SAML\/OIDC\) with SCIM provisioning.+Bring Your Own Cloud/,
			)
			expect(text).toContain("](https://maple.dev/pricing)")
		},
	)

	it("/pricing.md puts SSO and SCIM on the Enterprise plan", async () => {
		expect(await text(pricingMd({ site }))).toMatch(/Enterprise[\s\S]+SSO \(SAML\/OIDC\) with SCIM/)
	})
})
