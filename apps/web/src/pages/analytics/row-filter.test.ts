import { expect, it } from "vitest"
import { withRowFilter } from "./AnalyticsPage"

it("a site's page row sets its site too, and the same row again clears both", () => {
	const picked = withRowFilter({ country: "DE" }, "pagePath", "/pricing", "docs.example.com", null)
	expect(picked).toMatchObject({ country: "DE", pagePath: "/pricing", host: "docs.example.com" })

	const other = withRowFilter(picked, "pagePath", "/pricing", "example.com", null)
	expect(other).toMatchObject({ pagePath: "/pricing", host: "example.com" })

	const cleared = withRowFilter(picked, "pagePath", "/pricing", "docs.example.com", null)
	expect([cleared.pagePath, cleared.host, cleared.country]).toEqual([undefined, undefined, "DE"])
})

it("the same row clears both once the table holds that site alone, but keeps a site the viewer picked", () => {
	const picked = { pagePath: "/pricing", host: "docs.example.com" }
	const undone = withRowFilter(picked, "pagePath", "/pricing", undefined, "docs.example.com")
	expect([undone.pagePath, undone.host]).toEqual([undefined, undefined])

	const kept = withRowFilter(picked, "pagePath", "/pricing", undefined, null)
	expect([kept.pagePath, kept.host]).toEqual([undefined, "docs.example.com"])
})
