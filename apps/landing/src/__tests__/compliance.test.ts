import { describe, expect, it } from "vitest"
import { GET as euMd } from "../pages/eu.md"
import { GET as pricingMd } from "../pages/pricing.md"
import { GET as securityMd } from "../pages/security.md"
import { GET as llmsTxt } from "../pages/llms.txt"

const context = { site: new URL("https://maple.dev") } as Parameters<typeof euMd>[0]

describe("compliance in the .md twins", () => {
	it("lists the DPA as available and the audits as in progress", async () => {
		for (const [_, route] of [
			["/pricing.md", pricingMd],
			["/eu.md", euMd],
			["/security.md", securityMd],
		] as const) {
			const body = await (await route(context)).text()
			expect(body, String(_)).toContain("## Compliance")
			expect(body, String(_)).toContain("| DPA | Available |")
			expect(body, String(_)).toContain("| SOC 2 Type II | In progress |")
			expect(body, String(_)).toContain("| ISO 27001 | In progress |")
			expect(body, String(_)).toContain(
				"Request the DPA from [privacy@maple.dev](mailto:privacy@maple.dev).",
			)
			expect(body, String(_)).toMatch(
				/append-only audit log records every action .+ kept for six years/,
			)
		}
	})

	it("/llms.txt states the audit log and the certification status", async () => {
		const body = await llmsTxt(context).text()
		expect(body).toContain("## Security and compliance")
		expect(body).toMatch(/append-only audit log records every action .+ kept for six years/)
		expect(body).toContain("SOC 2 Type II and ISO 27001 audits are in progress.")
	})
})
